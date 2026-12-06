import ansiEscapes from 'ansi-escapes';
import cliCursor from 'cli-cursor';
import stringWidth from 'string-width';

const create = (stream, { showCursor = false } = {}) => {
    let previousLineCount = 0;
    let previousOutput = '';
    let hasHiddenCursor = false;

    const renderWithClearedLineEnds = (output) => {
        const cols = stream.columns || 80;
        const lines = output.split('\n');
        return lines.map((line) => {
            if (stringWidth(line) >= cols) return line;
            return line + ansiEscapes.eraseEndLine;
        }).join('\n');
    };

    const render = (str) => {
        if (!showCursor && !hasHiddenCursor) {
            cliCursor.hide();
            hasHiddenCursor = true;
        }

        const output = str + '\n';
        if (output === previousOutput) {
            return;
        }

        const nextLineCount = output.split('\n').length;

        if (previousLineCount > 1) {
            stream.write(ansiEscapes.cursorUp(previousLineCount - 1));
        }
        stream.write(renderWithClearedLineEnds(output));
        if (nextLineCount < previousLineCount) {
            stream.write(ansiEscapes.eraseDown);
        }

        previousOutput = output;
        previousLineCount = nextLineCount;
    };

    render.clear = () => {
        stream.write(ansiEscapes.eraseLines(previousLineCount));
        previousOutput = '';
        previousLineCount = 0;
    };

    render.sync = (str) => {
        const output = str + '\n';
        previousOutput = output;
        previousLineCount = output.split('\n').length;
    };

    render.done = () => {
        previousOutput = '';
        previousLineCount = 0;
        if (!showCursor) {
            cliCursor.show();
            hasHiddenCursor = false;
        }
    };

    return render;
};

const logUpdate = { create };
export default logUpdate;
