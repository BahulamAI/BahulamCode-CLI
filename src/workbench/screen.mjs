/** The persistent, alternate-screen Ink shell for an interactive Workbench session. */
import { renderView, formatUsageMeter, detectInk } from '../tui/index.mjs';
import { VIEW_NAMES, VIEW_HELP_LINES, viewName } from '../tui/lib/view-labels.mjs';

export function canUseWorkbenchScreen({ stdin = process.stdin, stdout = process.stdout, env = process.env } = {}) {
    return Boolean(stdin.isTTY && stdout.isTTY && env.TERM !== 'dumb' && env.NO_COLOR !== '1');
}

export async function createWorkbenchScreen({ store, onMessage, onClose, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr }) {
    if (!canUseWorkbenchScreen({ stdin, stdout })) return null;
    const detection = await detectInk();
    if (!detection.ok) return null;
    const React = await import('react');
    const Ink = detection.ink;
    let rerender = () => {};
    let closed = false;
    let resolveClosed;
    const done = new Promise(resolve => { resolveClosed = resolve; });

    function Screen() {
        const [, setRevision] = React.useState(0);
        const [view, setView] = React.useState('3');
        const [input, setInput] = React.useState('');
        const [status, setStatus] = React.useState('ready');
        const [scroll, setScroll] = React.useState(0);
        const [busy, setBusy] = React.useState(false);
        const [showHelp, setShowHelp] = React.useState(false);
        const inputRef = React.useRef('');
        const busyRef = React.useRef(false);
        const viewRef = React.useRef('3');
        const turnController = React.useRef(null);
        const turnPromise = React.useRef(null);
        rerender = () => setRevision(n => n + 1);
        const columns = Math.max(30, stdout.columns || 80);
        const rows = Math.max(12, stdout.rows || 24);
        const paneRows = Math.max(1, rows - 12);
        const innerWidth = Math.max(20, columns - 4);
        // Views keep their own legacy chrome on line one; the shell supplies chrome instead.
        const content = showHelp
            ? [...VIEW_HELP_LINES]
            : renderView(view, store, { cols: innerWidth, rows: 10000, ansi: false, shell: true, keepOpenUntilQ: false }).slice(1);
        const visibleRows = content.length > paneRows ? Math.max(1, paneRows - 1) : paneRows;
        const maxScroll = Math.max(0, content.length - visibleRows);
        const offset = Math.min(scroll, maxScroll);
        const visible = content.slice(offset, offset + visibleRows);
        const meter = formatUsageMeter(store.run?.usage) || '0 in · 0 out · $0.0000 · model pending';

        const close = () => {
            if (closed) return;
            closed = true;
            turnController.current?.abort();
            Promise.resolve(turnPromise.current).catch(() => {}).then(() => onClose?.()).finally(() => resolveClosed());
        };
        const submit = async (raw) => {
            const line = raw.trim();
            if (!line) return;
            if (line === '/quit' || line === '/exit' || line === 'quit' || line === 'q' || line === '\\q') return close();
            if (line === '/help' || line === '?' || line === 'h') {
                setShowHelp(true);
                setScroll(0);
                setStatus('help · 0–8 switch views · j/k navigate · q quit');
                return;
            }
            if (/^[0-8]$/.test(line)) {
                setShowHelp(false);
                viewRef.current = line;
                setView(line);
                setScroll(0);
                return;
            }
            if (line === 'j' || line === 'k') {
                setShowHelp(false);
                const order = Object.keys(VIEW_NAMES);
                const index = order.indexOf(viewRef.current);
                const next = order[(index + (line === 'j' ? -1 : 1) + order.length) % order.length];
                viewRef.current = next;
                setView(next);
                setScroll(0);
                return;
            }
            if (busyRef.current) {
                setStatus('turn in progress; submit after it completes');
                return;
            }
            busyRef.current = true;
            setShowHelp(false);
            setBusy(true);
            setStatus('thinking…');
            const controller = new AbortController();
            turnController.current = controller;
            try {
                const pending = onMessage(line, message => { setStatus(message); }, controller.signal);
                turnPromise.current = pending;
                const handled = await pending;
                if (controller.signal.aborted) return;
                if (!handled) return;
                viewRef.current = '7';
                setView('7');
                setScroll(0);
                setStatus('complete');
            } catch (error) {
                setStatus(`error: ${error.message}`);
            } finally {
                turnController.current = null;
                turnPromise.current = null;
                busyRef.current = false;
                setBusy(false);
                setRevision(n => n + 1);
            }
        };

        Ink.useInput((value, key) => {
            if (key.ctrl && value === 'c') return close();
            if (key.upArrow || key.pageUp) return setScroll(n => Math.max(0, n - (key.pageUp ? paneRows : 1)));
            if (key.downArrow || key.pageDown) return setScroll(n => Math.min(maxScroll, n + (key.pageDown ? paneRows : 1)));
            if (key.return) {
                const line = inputRef.current;
                inputRef.current = '';
                setInput('');
                void submit(line);
                return;
            }
            if (key.backspace || key.delete) {
                inputRef.current = inputRef.current.slice(0, -1);
                setInput(inputRef.current);
                return;
            }
            if (!key.ctrl && !key.meta && value && !/\p{Cc}/u.test(value)) {
                inputRef.current += value;
                setInput(inputRef.current);
            }
        });

        return React.createElement(Ink.Box, { flexDirection: 'column', width: columns, height: rows },
            React.createElement(Ink.Box, { borderStyle: 'round', height: 3, width: columns, paddingX: 1 },
                React.createElement(Ink.Text, { bold: true, wrap: 'truncate-end' }, `bahulam-tui :: ${showHelp ? 'Help' : viewName(view)}  [LOCAL · IN-MEM]  [0–8 switch] [j/k navigate]`)),
            React.createElement(Ink.Box, { borderStyle: 'round', flexDirection: 'column', height: rows - 10, width: columns, paddingX: 1 },
                ...visible.map((line, index) => React.createElement(Ink.Text, { key: `${offset}-${index}`, wrap: 'truncate-end' }, line)),
                maxScroll > 0 ? React.createElement(Ink.Text, { dimColor: true }, `↑/↓ ${offset + 1}–${Math.min(offset + visibleRows, content.length)}/${content.length}`) : null),
            React.createElement(Ink.Box, { borderStyle: 'single', flexDirection: 'column', height: 4, width: columns, paddingX: 1 },
                React.createElement(Ink.Text, { wrap: 'truncate-end' }, `● ${busy ? 'thinking…' : status}`),
                React.createElement(Ink.Text, { wrap: 'truncate-end' }, meter)),
            React.createElement(Ink.Box, { borderStyle: 'single', height: 3, width: columns, paddingX: 1 },
                React.createElement(Ink.Text, { wrap: 'truncate-end' }, `Message  ${input || (busy ? '' : 'Ask Bahulam to change or explain your code')}`)),
        );
    }

    stdout.write('\x1b[?1049h\x1b[H');
    let instance;
    try {
        instance = Ink.render(React.createElement(Screen), { stdout, stdin, stderr, exitOnCtrlC: false });
    } catch (error) {
        stdout.write('\x1b[?1049l');
        throw error;
    }
    const resize = () => instance.rerender(React.createElement(Screen));
    stdout.on('resize', resize);
    return {
        done,
        refresh: () => rerender(),
        close: async () => {
            if (closed) return;
            closed = true;
            // The component's close path handles cancellation for user input.
            await onClose?.();
            resolveClosed();
        },
        dispose: () => {
            stdout.off('resize', resize);
            instance.unmount();
            stdout.write('\x1b[?1049l');
        },
    };
}
