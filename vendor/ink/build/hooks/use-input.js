import { useEffect, useRef } from 'react';
import parseKeypress, { nonAlphanumericKeys } from '../parse-keypress.js';
import reconciler from '../reconciler.js';
import useStdin from './use-stdin.js';

const IS_LINUX = process.platform === 'linux';
const CSI_U_WITH_TRAILING_NEWLINE_PATTERN = /^(\x1b\[(\d+)(?:;(\d+))?(?::(\d+))?u)(?:\r?\n)$/;
const CSI_PROTOCOL_REPORT_PATTERN = /^(?:\x1b\[\?(?:\d+;)*\d+[uc])+$/;
const BARE_ENTER_SUPPRESSION_WINDOW_MS = 75;

const isLinuxPlatform = (platform = process.platform) => platform === 'linux';
const isProtocolReportSequence = (data) => typeof data === 'string' && CSI_PROTOCOL_REPORT_PATTERN.test(data);
const stripTrailingNewlineFromCsiU = (data) => {
    if (typeof data !== 'string') {
        return data;
    }
    const match = data.match(CSI_U_WITH_TRAILING_NEWLINE_PATTERN);
    return match ? match[1] : data;
};
const shouldSuppressBareEnterAfterModifiedEnter = (data, suppressBareEnter, platform = process.platform) =>
    isLinuxPlatform(platform) && suppressBareEnter && (data === '\n' || data === '\r');
const shouldStartModifiedEnterSuppression = (keypress, platform = process.platform) =>
    isLinuxPlatform(platform) &&
    keypress?.name === 'return' &&
    (keypress.shift || keypress.ctrl || keypress.meta || keypress.option);
const shouldTreatAsReturn = (keypressName, platform = process.platform) =>
    keypressName === 'return' || (isLinuxPlatform(platform) && keypressName === 'enter');

export const __lettaUseInputTestUtils = {
    isLinuxPlatform,
    isProtocolReportSequence,
    stripTrailingNewlineFromCsiU,
    shouldSuppressBareEnterAfterModifiedEnter,
    shouldStartModifiedEnterSuppression,
    shouldTreatAsReturn,
};

const useInput = (inputHandler, options = {}) => {
    const { stdin, setRawMode, internal_exitOnCtrlC, internal_eventEmitter } = useStdin();

    const handlerRef = useRef(inputHandler);
    handlerRef.current = inputHandler;

    useEffect(() => {
        if (options.isActive === false) {
            return;
        }
        setRawMode(true);
        return () => {
            setRawMode(false);
        };
    }, [options.isActive, setRawMode]);

    useEffect(() => {
        if (options.isActive === false) {
            return;
        }

        let suppressBareEnter = false;
        let suppressBareEnterUntil = 0;

        const handleData = (data) => {
            if (data && typeof data === 'object' && data.isPasted) {
                const key = {
                    upArrow: false,
                    downArrow: false,
                    leftArrow: false,
                    rightArrow: false,
                    pageDown: false,
                    pageUp: false,
                    return: false,
                    escape: false,
                    ctrl: false,
                    shift: false,
                    tab: false,
                    backspace: false,
                    delete: false,
                    meta: false,
                    isPasted: true
                };
                reconciler.batchedUpdates(() => {
                    handlerRef.current(data.sequence || data.raw || '', key);
                });
                return;
            }

            if (typeof data === 'string') {
                if (isProtocolReportSequence(data)) {
                    return;
                }

                data = stripTrailingNewlineFromCsiU(data);

                if (IS_LINUX && suppressBareEnter && Date.now() > suppressBareEnterUntil) {
                    suppressBareEnter = false;
                    suppressBareEnterUntil = 0;
                }

                if (shouldSuppressBareEnterAfterModifiedEnter(data, suppressBareEnter)) {
                    suppressBareEnter = false;
                    suppressBareEnterUntil = 0;
                    return;
                }
            }

            let keypress = parseKeypress(data);
            
            if (!keypress.name && typeof data === 'string') {
                let keycode = null;
                let modifier = 0;
                let event = 1;

                const csiUMatch = data.match(/^\x1b\[(\d+)(?:;(\d+))?(?::(\d+))?u$/);
                if (csiUMatch) {
                    keycode = parseInt(csiUMatch[1], 10);
                    modifier = parseInt(csiUMatch[2] || '1', 10) - 1;
                    event = csiUMatch[3] ? parseInt(csiUMatch[3], 10) : 1;
                } else {
                    const modifyOtherKeysMatch = data.match(/^\x1b\[27;(\d+);(\d+)~$/);
                    if (modifyOtherKeysMatch) {
                        modifier = parseInt(modifyOtherKeysMatch[1], 10) - 1;
                        keycode = parseInt(modifyOtherKeysMatch[2], 10);
                    }
                }

                if (keycode !== null) {
                    if (event === 3) {
                        return;
                    }
                    
                    const csiUKeyMap = {
                        9: 'tab',
                        13: 'return',
                        27: 'escape',
                        32: 'space',
                        127: 'backspace',
                    };
                    const csiUSeqMap = {
                        9: '\t',
                        13: '\r',
                        27: '\x1b',
                        32: ' ',
                        127: '\x7f',
                    };
                    
                    let name = csiUKeyMap[keycode] || '';
                    let seq = csiUSeqMap[keycode] || data;
                    
                    if (!name && keycode >= 97 && keycode <= 122) {
                        name = String.fromCharCode(keycode);
                        seq = String.fromCharCode(keycode);
                    } else if (!name && keycode >= 65 && keycode <= 90) {
                        name = String.fromCharCode(keycode + 32);
                        seq = String.fromCharCode(keycode + 32);
                    }
                    
                    if (name) {
                        keypress = {
                            name,
                            ctrl: !!(modifier & 4),
                            meta: !!(modifier & 10),
                            shift: !!(modifier & 1),
                            option: false,
                            sequence: seq,
                            raw: data,
                        };
                    }
                }
            }

            if (shouldStartModifiedEnterSuppression(keypress)) {
                suppressBareEnter = true;
                suppressBareEnterUntil = Date.now() + BARE_ENTER_SUPPRESSION_WINDOW_MS;
            } else if (IS_LINUX && keypress.name === 'enter' && suppressBareEnter) {
                suppressBareEnter = false;
                suppressBareEnterUntil = 0;
                return;
            }
            
            const key = {
                upArrow: keypress.name === 'up',
                downArrow: keypress.name === 'down',
                leftArrow: keypress.name === 'left',
                rightArrow: keypress.name === 'right',
                pageDown: keypress.name === 'pagedown',
                pageUp: keypress.name === 'pageup',
                return: shouldTreatAsReturn(keypress.name),
                escape: keypress.name === 'escape',
                ctrl: keypress.ctrl,
                shift: keypress.shift,
                tab: keypress.name === 'tab',
                backspace: keypress.name === 'backspace',
                delete: keypress.name === 'delete',
                meta: keypress.meta || keypress.name === 'escape' || keypress.option,
                isPasted: false
            };

            if (process.env.LETTA_DEBUG_KEYS === '1') {
                const rawHex = typeof data === 'string'
                    ? [...data].map(c => '0x' + c.charCodeAt(0).toString(16).padStart(2, '0')).join(' ')
                    : '(non-string)';
                // eslint-disable-next-line no-console
                console.error(`[debug:ink-keypress] raw=${rawHex} name="${keypress.name}" seq="${keypress.sequence}" key={escape:${key.escape},tab:${key.tab},shift:${key.shift},ctrl:${key.ctrl},meta:${key.meta}}`);
            }

            let input = (keypress.ctrl ? keypress.name : keypress.sequence) ?? '';
            const seq = typeof keypress.sequence === 'string' ? keypress.sequence : '';
            if (seq === '\u001B[I' || seq === '\u001B[O' || input === '[I' || input === '[O' || /^(?:\[I|\[O)+$/.test(input || '')) {
                return;
            }

            if (nonAlphanumericKeys.includes(keypress.name)) {
                input = '';
            }

            if (input.length === 1 && typeof input[0] === 'string' && /[A-Z]/.test(input[0])) {
                key.shift = true;
            }

            if (!(input === 'c' && key.ctrl) || !internal_exitOnCtrlC) {
                reconciler.batchedUpdates(() => {
                    handlerRef.current(input, key);
                });
            }
        };

        internal_eventEmitter?.on('input', handleData);
        return () => {
            internal_eventEmitter?.removeListener('input', handleData);
        };
    }, [options.isActive, stdin, internal_exitOnCtrlC]);
};

export default useInput;
