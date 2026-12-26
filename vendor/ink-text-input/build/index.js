import chalk from 'chalk';
import { Text, Transform, useInput } from 'ink';
import React, { useEffect, useRef, useState } from 'react';

const CURSOR_SENTINEL = '\u{10FFFD}';

export function isControlSequence(input, key) {
    if (key?.isPasted) return true;

    if (key.tab || (key.ctrl && input === 'c')) return true;
    if (key.shift && key.tab) return true;

    if (key.return && (key.shift || key.meta || key.ctrl)) return true;

    if (key.ctrl && (input === 'w' || input === 'W')) return true;

    if (key.ctrl && input && /^[a-z]$/i.test(input) && !['a', 'e', 'k', 'u', 'y'].includes(input.toLowerCase())) return true;

    if (key.meta && input) return true;

    if (input && typeof input === 'string' && input.startsWith('\x1b') && input.length > 1) return true;

    if (key.delete && globalThis.__lettaForwardDeleteTimestamp && 
        (Date.now() - globalThis.__lettaForwardDeleteTimestamp) < 100) {
        return true;
    }

    return false;
}

function TextInput({ value: originalValue, placeholder = '', focus = true, mask, highlightPastedText = false, showCursor = true, onChange, onSubmit, externalCursorOffset, onCursorOffsetChange, ignoreCtrlWordKeys = false }) {
    const [state, setState] = useState({ cursorOffset: (originalValue || '').length, cursorWidth: 0, killBuffer: '' });
    const { cursorOffset, cursorWidth, killBuffer } = state;
    const latestValueRef = useRef(originalValue || '');
    latestValueRef.current = originalValue || '';
    useEffect(() => {
        setState(previousState => {
            if (!focus || !showCursor) {
                return previousState;
            }
            const newValue = latestValueRef.current;
            if (previousState.cursorOffset > newValue.length - 1) {
                return { ...previousState, cursorOffset: newValue.length, cursorWidth: 0 };
            }
            return previousState;
        });
    }, [originalValue, focus, showCursor]);
    useEffect(() => {
        if (typeof externalCursorOffset === 'number') {
            const newValue = originalValue || '';
            const clamped = Math.max(0, Math.min(externalCursorOffset, newValue.length));
            setState(prev => ({ ...prev, cursorOffset: clamped, cursorWidth: 0 }));
            if (typeof onCursorOffsetChange === 'function') onCursorOffsetChange(clamped);
        }
    }, [externalCursorOffset, originalValue, onCursorOffsetChange]);
    const cursorActualWidth = highlightPastedText ? cursorWidth : 0;
    const value = mask ? mask.repeat(originalValue.length) : originalValue;
    let renderedValue = value;
    let renderedPlaceholder = placeholder ? chalk.grey(placeholder) : undefined;
    if (showCursor && focus) {
        renderedPlaceholder = placeholder.length > 0 ? chalk.inverse(placeholder[0]) + chalk.grey(placeholder.slice(1)) : CURSOR_SENTINEL;
        renderedValue = value.length > 0 ? '' : CURSOR_SENTINEL;
        let i = 0;
        for (const char of value) {
            const isCursorPosition = i >= cursorOffset - cursorActualWidth && i <= cursorOffset;
            if (isCursorPosition && char === '\n') {
                renderedValue += CURSOR_SENTINEL + char;
            } else {
                renderedValue += isCursorPosition ? chalk.inverse(char) : char;
            }
            i++;
        }
        if (value.length > 0 && cursorOffset === value.length) {
            renderedValue += CURSOR_SENTINEL;
        }
    }
    useInput((input, key) => {
        if (ignoreCtrlWordKeys && key.ctrl && (key.backspace || key.leftArrow || key.rightArrow)) {
            return;
        }
        if (isControlSequence(input, key)) {
            return;
        }
        if (key.return) {
            if (onSubmit) {
                onSubmit(originalValue);
            }
            return;
        }
        let nextCursorOffset = cursorOffset;
        let nextValue = originalValue;
        let nextCursorWidth = 0;
        let nextKillBuffer = killBuffer;
        if (key.leftArrow || key.rightArrow) {
            if (key.meta) {
                return;
            }
            if (showCursor) {
                nextCursorOffset += key.leftArrow ? -1 : 1;
            }
        }
        else if (key.upArrow || key.downArrow) {
            return;
        }
        else if (key.backspace || key.delete) {
            if (key.meta) {
                return;
            }
            if (cursorOffset > 0) {
                nextValue = originalValue.slice(0, cursorOffset - 1) + originalValue.slice(cursorOffset, originalValue.length);
                nextCursorOffset--;
            }
        }
        else if (key.ctrl && input === 'a') {
            if (showCursor) {
                nextCursorOffset = 0;
            }
        }
        else if (key.ctrl && input === 'e') {
            if (showCursor) {
                nextCursorOffset = originalValue.length;
            }
        }
        else if (key.ctrl && input === 'k') {
            if (cursorOffset < originalValue.length) {
                nextKillBuffer = originalValue.slice(cursorOffset);
                nextValue = originalValue.slice(0, cursorOffset);
            }
        }
        else if (key.ctrl && input === 'u') {
            if (cursorOffset > 0) {
                nextKillBuffer = originalValue.slice(0, cursorOffset);
                nextValue = originalValue.slice(cursorOffset);
                nextCursorOffset = 0;
            }
        }
        else if (key.ctrl && input === 'y') {
            if (killBuffer) {
                nextValue = originalValue.slice(0, cursorOffset) + killBuffer + originalValue.slice(cursorOffset);
                nextCursorOffset = cursorOffset + killBuffer.length;
            }
        }
        else {
            nextValue = originalValue.slice(0, cursorOffset) + input + originalValue.slice(cursorOffset, originalValue.length);
            nextCursorOffset += input.length;
            if (input.length > 1) {
                nextCursorWidth = input.length;
            }
        }
        nextCursorOffset = Math.max(0, Math.min(nextCursorOffset, nextValue.length));
        setState(prev => ({ ...prev, cursorOffset: nextCursorOffset, cursorWidth: nextCursorWidth, killBuffer: nextKillBuffer }));
        if (typeof onCursorOffsetChange === 'function') onCursorOffsetChange(nextCursorOffset);
        if (nextValue !== originalValue) {
            latestValueRef.current = nextValue;
            onChange(nextValue);
        }
    }, { isActive: focus });
    return (React.createElement(Transform, { transform: line => line.replaceAll(CURSOR_SENTINEL, chalk.inverse(' ')) },
        React.createElement(Text, null, placeholder ? (value.length > 0 ? renderedValue : renderedPlaceholder) : renderedValue)));
}
export default TextInput;
export function UncontrolledTextInput({ initialValue = '', ...props }) {
    const [value, setValue] = useState(initialValue);
    return React.createElement(TextInput, { ...props, value: value, onChange: setValue });
}
