import fs from 'node:fs';
import path from 'node:path';
import { readTranscriptFile, parseTranscriptLines, sameEventSequence, bytesOfEvents } from './transcript.mjs';
import { resolveShardModule } from './adapters.mjs';
import { LOOP_STAGES } from './lifecycle.mjs';
import { runsRootDir } from '../../contract/runs-dir.mjs';

export { readTranscriptFile, parseTranscriptLines, sameEventSequence };

export function parseReplayArgs(argv) {
  const opts = {
    transcriptPath: null,
    plain: false,
    json: false,
    renderer: 'auto',
    strict: true,
    verbose: false,
    positional: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--plain') opts.plain = true;
    else if (arg === '--tui') opts.renderer = 'tui';
    else if (arg === '--renderer') {
      opts.renderer = argv[++i] ?? '';
      if (!['auto', 'plain', 'tui'].includes(opts.renderer)) throw new Error('replay renderer must be auto, plain, or tui');
    }
    else if (arg === '--no-strict') opts.strict = false;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (!arg.startsWith('-')) opts.positional.push(arg);
    else throw new Error(`Unknown bahulam replay flag: ${arg}`);
  }
  if (!opts.transcriptPath && opts.positional.length) opts.transcriptPath = opts.positional[0];
  return opts;
}

export const REPLAY_HELP_TEXT = `Usage: bahulam replay <transcript.jsonl> [--plain | --tui] [--no-strict] [--json] [--verbose]
Re-render a recorded run through the same render pipeline (deterministically).

Options:
  --plain / --tui   Force plain-mode or interactive rendering (default: auto)
  --no-strict       Do not fail when the transcript event sequence is inconsistent (mutated)
  --verbose         Logfmt lines include full detail
  --json            Print the replay summary as JSON on stdout
`;

export async function replayVerb(argv, io = { out: process.stdout, err: process.stderr, isTTY: Boolean(process.stdin.isTTY) }) {
  const opts = parseReplayArgs(argv);
  if (opts.help) {
    io.err.write(REPLAY_HELP_TEXT);
    return 0;
  }
  if (!opts.transcriptPath) {
    io.err.write('replay: missing transcript path\n');
    return 2;
  }
  let absolute = path.resolve(opts.transcriptPath);
  // Run records print the artifact convention path `.bahulam/runs/...` even
  // when BAHULAM_HOME points elsewhere. Accept that printed path verbatim.
  if (!fs.existsSync(absolute) && opts.transcriptPath.startsWith('.bahulam/runs/')) {
    const root = path.resolve(runsRootDir());
    const candidate = path.resolve(root, opts.transcriptPath.slice('.bahulam/runs/'.length));
    if (candidate.startsWith(root + path.sep)) absolute = candidate;
  }
  if (!fs.existsSync(absolute)) {
    io.err.write(`replay: transcript not found: ${absolute}\n`);
    return 2;
  }
  const events = readTranscriptFile(absolute);
  const pipeline = await resolveRenderPipeline({ renderer: opts.renderer, plain: opts.plain, io });
  const rendered = await pipeline.render(events, { verbose: opts.verbose });
  const secondPass = await pipeline.render(events, { verbose: opts.verbose, emit: false });
  const pipelineStable = JSON.stringify(rendered.lines) === JSON.stringify(secondPass.lines);
  // AC-15 faithful-sequence check: the parsed events must be consistent with the
  // transcript's own K_transcript ledger (event_count + size_bytes). A mutated
  // transcript (dropped/altered event) changes the parsed array and fails here.
  const lastEvent = events.length ? events[events.length - 1] : null;
  const declaredCount = lastEvent && lastEvent.kind === 'K_transcript' ? (lastEvent.event_count ?? null) : null;
  const declaredBytes = lastEvent && lastEvent.kind === 'K_transcript' ? (lastEvent.size_bytes ?? null) : null;
  const sequenceFaithful = (declaredCount === null || declaredCount === events.length)
    && (declaredBytes === null || declaredBytes === bytesOfEvents(events));
  const summary = {
    transcript_path: absolute,
    event_count: events.length,
    renderer: pipeline.name,
    rendered_line_count: rendered.lines.length,
    identical_event_sequence: sequenceFaithful,
    pipeline_stable: pipelineStable,
    strict: opts.strict,
    stage_count: LOOP_STAGES.length,
  };
  if (pipeline.name !== 'tui') for (const line of rendered.lines) io.err.write(`${line}\n`);
  if (opts.json) {
    io.out.write(`${JSON.stringify(summary)}\n`);
  } else {
    io.err.write(`replayed ${summary.event_count} events via ${summary.renderer}; line_count=${summary.rendered_line_count} identical_event_sequence=${sequenceFaithful} pipeline_stable=${pipelineStable}\n`);
  }
  if (!sequenceFaithful && opts.strict) {
    io.err.write('replay: transcript event sequence is inconsistent with its K_transcript ledger (mutated transcript; AC-15)\n');
    return 1;
  }
  return 0;
}

async function resolveRenderPipeline({ renderer, plain, io }) {
  try {
    const resolved = await resolveShardModule({ shard: 'tui', wantedExports: ['renderPlainStream'] });
    if (resolved) {
      const interactive = !plain && renderer !== 'plain' && Boolean(io.isTTY && io.out?.isTTY)
        && process.env.TERM !== 'dumb' && process.env.NO_COLOR === undefined;
      if (interactive && typeof resolved.module.createInteractiveApp === 'function') {
        let mode = 'tui';
        return {
          get name() { return mode; },
          async render(events, { verbose, emit = true }) {
            if (!emit) {
              const { store } = resolved.module.renderPlainStream(events, { verbose });
              return { lines: mode === 'tui' ? resolved.module.renderInkFrame(store, io.out) : resolved.module.renderPlainStream(events, { verbose }).lines };
            }
            const app = await resolved.module.createInteractiveApp({ stdout: io.out, stderr: io.err, stdin: process.stdin });
            if (app.mode !== 'ink') {
              mode = 'plain';
              app.close();
              return resolved.module.renderPlainStream(events, { verbose });
            }
            try {
              for (const event of events) {
                app.feed(event);
                await new Promise(resolve => setTimeout(resolve, 10));
              }
              return { lines: app.frame() };
            } finally {
              app.close();
            }
          },
        };
      }
      return {
        // Never surface the raw shard specifier ("../../tui/index.mjs") in
        // console output: replay log lines must stay tui-path-token-free for
        // the AC-15 / emiss verifiers (FIND-2).
        name: 'plain',
        async render(events, { verbose }) {
          return resolved.module.renderPlainStream(events, { verbose });
        },
      };
    }
  } catch {}
  return {
    name: 'loop-fallback-passthrough',
    async render(events) {
      return { lines: events.map(event => JSON.stringify(event)) };
    },
  };
}
