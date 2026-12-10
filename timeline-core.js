// Transcript (.jsonl) lines → the events the Chat view and world mode's Conversation tab draw.
// Pure: main.js passes its tool labeller (fmtTool) and its system-message test.
const TL_TEXT_MAX = 20000, TL_OUT_MAX = 4000, TL_DIFF_MAX = 6000, TL_IMG_MAX = 400000, TL_VIS_MAX = 200000, TL_THUMB_MAX = 150000;
const cap = (t, n) => t.length > n ? t.slice(0, n) + '…' : t;
// A command's output keeps its end too: a failing test run or a build says what happened last.
const capEnds = (t, n) => t.length > n ? t.slice(0, n * 0.4) + '\n…\n' + t.slice(-n * 0.6) : t;

// What the Chat view shows for a call besides fmtTool's label: its target, a command, an edit's before/after.
const ARG_KEYS = ['file_path', 'notebook_path', 'command', 'description', 'pattern', 'path', 'glob', 'url', 'query', 'subagent_type', 'skill'];
// A Monitor event's notice: the CLI prints the event's line itself, then the watch's name ("Monitor event: ok … · name"),
// not the bare summary 'Monitor event: "name"'.
function bgNoteText(summary, event) {
  const ev = (event || '').replace(/\s+/g, ' ').trim(), m = /^Monitor event: "([\s\S]*)"$/.exec(summary);
  return ev && m ? `Monitor event: ${ev} · ${m[1]}` : summary;
}
function toolArgs(name, inp) {
  const o = {};
  for (const k of ARG_KEYS) if (typeof inp[k] === 'string') o[k] = cap(inp[k], 2000);
  if (name === 'Edit') { if (inp.replace_all) o.all = true; o.old = cap(String(inp.old_string || ''), TL_DIFF_MAX); o.new = cap(String(inp.new_string || ''), TL_DIFF_MAX); }
  else if (name === 'MultiEdit' && Array.isArray(inp.edits)) { o.old = cap(inp.edits.map(e => e.old_string || '').join('\n'), TL_DIFF_MAX); o.new = cap(inp.edits.map(e => e.new_string || '').join('\n'), TL_DIFF_MAX); }
  else if (name === 'Write') { o.old = ''; o.new = cap(String(inp.content || ''), TL_DIFF_MAX); }
  else if (name === 'AskUserQuestion' && Array.isArray(inp.questions) && inp.questions[0]) { const q = inp.questions[0]; o.question = cap(String(q.question || ''), 600); o.options = (q.options || []).map(x => ({ label: cap(String(x.label || ''), 200), desc: cap(String(x.description || ''), 300) })); if (q.header) o.header = cap(String(q.header), 60); if (inp.questions.length > 1) o.steps = inp.questions.map(x => ({ h: cap(String(x.header || ''), 60), q: cap(String(x.question || ''), 600) }));
    // Each option's preview whole: the CLI shows only what fits beside the options ("✂ 14 lines hidden").
    const prevs = inp.questions.map(x => ({ q: cap(String(x.question || ''), 600), p: (x.options || []).map(y => cap(String(y.preview || ''), 4000)) })).filter(x => x.p.some(Boolean));
    if (prevs.length) o.prevs = prevs; }
  else if (name === 'ExitPlanMode' && typeof inp.plan === 'string') o.plan = cap(inp.plan, TL_TEXT_MAX);
  else if (name === 'Artifact') { for (const k of ['title', 'description', 'action', 'icon']) if (typeof inp[k] === 'string') o[k] = cap(inp[k], 400); }
  else if ((name === 'Agent' || name === 'Task') && typeof inp.prompt === 'string') o.prompt = cap(inp.prompt, TL_TEXT_MAX);
  // An inline visual (mcp show_visual): the chat draws its HTML, so it survives whole up to TL_VIS_MAX per variant.
  else if (/(^|__)show_visual$/.test(name || '')) { if (typeof inp.title === 'string') o.title = cap(inp.title, 200); if (typeof inp.html === 'string') o.html = cap(inp.html, TL_VIS_MAX); if (Array.isArray(inp.variants)) o.variants = inp.variants.slice(0, 12).filter(v => v && typeof v === 'object').map(v => ({ label: cap(String(v.label || ''), 60), html: cap(String(v.html || ''), TL_VIS_MAX) })); }
  // Files an agent puts in front of you (SendUserFile): the chat shows its pictures in the thread, as the Claude app does.
  else if (name === 'SendUserFile') {
    const fs = (Array.isArray(inp.files) ? inp.files : [inp.file || inp.file_path || inp.path]).map(f => typeof f === 'string' ? f : f && typeof f === 'object' ? (f.path || f.file_path || '') : '').filter(Boolean);
    o.files = fs.slice(0, 24).map(f => cap(f, 1000));
    if (typeof inp.caption === 'string') o.caption = cap(inp.caption, 4000);
  }
  else if (name === 'TodoWrite' && Array.isArray(inp.todos)) o.todos = inp.todos.map(t => ({ text: cap(String(t.content || ''), 300), status: t.status }));
  return o;
}

// A local command's output ("⎿ Login successful…"), its colour codes removed: a sub-line under the command.
// null when empty, undefined when it isn't one.
function stdoutNote(content, ts) {
  const out = /<local-command-std(?:out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/.exec(content); if (!out) return undefined;
  const t = out[1].replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/[ \t]+$/gm, '').trim(); // /context and friends colour their output
  return t ? [{ type: 'note', ts, kind: 'sub', text: cap(t, 2000) }] : null;
}

// A user turn: slash commands become one /name line, an interrupt its own marker, pasted images ride along as data URLs.
function promptEvents(ts, blocks, isSystemMessage) {
  const txt = blocks.filter(b => b.type === 'text').map(b => b.text || '').join('').trim();
  if (/^<local-command-std(?:out|err)>/.test(txt)) return stdoutNote(txt, ts); // /login writes its output as a user record
  const cmd = /^<command-name>\/?([^<]+)<\/command-name>/.exec(txt) || /<command-name>\/?([^<]+)<\/command-name>/.exec(txt);
  if (cmd) { const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(txt); return [{ type: 'command', ts, text: '/' + cmd[1].trim() + (args && args[1].trim() ? ' ' + cap(args[1].trim(), 2000) : '') }]; }
  if (/^\[Request interrupted by user/.test(txt)) return [{ type: 'interrupt', ts }];
  // Overlord's own nudge after a crash or restart ("Your Claude process crashed and your session was cut off, so it was
  // resumed…"): a marker in the thread, not something you typed.
  const cut = /^(.*?) and your session was cut off, so it was resumed/.exec(txt);
  if (cut) return [{ type: 'resumed', ts, text: cut[1] }];
  // A background shell or agent finished: the CLI tells the model with a <task-notification>.
  if (/^<task-notification>/.test(txt)) { const id = /<task-id>([^<]+)<\/task-id>/.exec(txt), st = /<status>([^<]+)<\/status>/.exec(txt), sm = /<summary>([\s\S]*?)<\/summary>/.exec(txt), evt = /<event>([\s\S]*?)<\/event>/.exec(txt); return id ? [{ type: 'bgdone', ts, taskId: id[1].trim(), status: st ? st[1].trim() : '', ...(sm && sm[1].trim() && { text: cap(bgNoteText(sm[1].trim(), evt && evt[1]), 2000) }), ...(/background work of its own still running/.test(txt) && { own: true }) }] : sm && sm[1].trim() ? [{ type: 'note', ts, text: cap(sm[1].trim(), 2000) }] : null; } // <summary>: the line the CLI prints (an id-less notice, "Stopped watching 1 artifact watch…", is a plain ● line); own: an agent that stopped with its own shells still going
  if (isSystemMessage(txt)) return null;
  // Another Claude session's message ("Another Claude session sent a message: <teammate-message …>"): a note from it.
  const tm = /<teammate-message\b([^>]*)>([\s\S]*?)(?:<\/teammate-message>|$)/.exec(txt);
  if (tm) { const at = (k) => (new RegExp(`${k}="([^"]*)"`).exec(tm[1]) || [])[1] || ''; return [{ type: 'peer', ts, from: at('teammate_id') || 'another session', summary: at('summary'), text: tm[2].trim() }]; }
  // Claude Code adds an "[Image: source: <path>]" line per pasted image (often as a record of its own). The path is kept:
  // an image too big to embed below still gets its thumbnail from the file.
  const paths = [...txt.matchAll(/\[Image: source: ([^\]]*)\]/g)].map(m => m[1].trim()).filter(Boolean);
  // A long paste comes back wrapped in <pasted_content id="…">…</pasted_content id="…">: what you sent is inside.
  const text = txt.replace(/\[Image: source: [^\]]*\]/g, '').replace(/\[Image: original \d+x\d+[^\]]*\]/g, '').replace(/<\/?pasted_content(?:\s+id="[^"]*")?>\n?/g, '').trim();
  if (!text && !blocks.some(b => b.type === 'image')) return paths.length ? [{ type: 'images', ts, paths }] : null;
  const images = blocks.filter(b => b.type === 'image' && b.source && b.source.type === 'base64' && (b.source.data || '').length <= TL_IMG_MAX)
    .map(b => `data:${b.source.media_type || 'image/png'};base64,${b.source.data}`);
  const ev = { type: 'prompt', ts, text: cap(text, TL_TEXT_MAX) };
  if (images.length) ev.images = images;
  if (paths.length) ev.paths = paths;
  return [ev];
}

// The CLI writes some reply text as a thinking block whose signature is tagged "narration" and prints it like any reply:
// it's text, not private thinking (the chat was hiding answers the CLI showed).
const isNarration = (b) => b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim() && Buffer.from(String(b.signature || '').slice(0, 48), 'base64').includes('narration');

function parseLineForTimeline(line, fmtTool, isSystemMessage) {
  try {
    const r = JSON.parse(line);
    const ts = r.timestamp || null;
    if (r.type === 'assistant' && Array.isArray(r.message?.content)) {
      // An API failure (rate limit, overload, login) is written as a synthetic assistant message: its own event.
      // Resuming a session cut off mid-turn, the CLI writes a placeholder reply ("No response requested.") under the
      // model <synthetic> to keep the turns paired: nobody said it, so it is not shown.
      if (r.message.model === '<synthetic>' && !r.isApiErrorMessage) return null;
      if (r.isApiErrorMessage) { const t = r.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n'); return [{ type: 'apierror', ts, text: cap(t, 2000), kind: r.error || '' }]; }
      const events = [];
      for (const b of r.message.content) {
        if (b.type === 'text' && b.text) events.push({ type: 'text', ts, text: cap(b.text, TL_TEXT_MAX) });
        else if (isNarration(b)) events.push({ type: 'text', ts, text: cap(b.thinking.trim(), TL_TEXT_MAX) });
        if (b.type === 'tool_use' && b.id) { const inp = b.input || {}; events.push({ type: 'tool', ts, name: b.name || 'unknown', text: fmtTool(b.name || '', inp), toolId: b.id, args: toolArgs(b.name, inp) }); }
      }
      // The record's token use rides on its first event, so the Chat view can total a turn's tokens and cost.
      const u = r.message.usage;
      if (events.length && u) events[0].u = { ...(r.message.id && { id: r.message.id }), m: r.message.model || '', i: u.input_tokens || 0, o: u.output_tokens || 0, cr: u.cache_read_input_tokens || 0, cw: u.cache_creation_input_tokens || 0 };
      return events.length ? events : null;
    }
    if (r.type === 'user') {
      const c = r.message?.content;
      // Meta text the CLI hides: a skill's instructions (from the Skill tool or its /command), another session's note,
      // a retry nudge. Only its "[Image: …]" lines matter here (they carry a pasted image's path).
      if (r.isMeta && !/^\[Image: source:/.test(typeof c === 'string' ? c : Array.isArray(c) ? ((c.find(b => b.type === 'text') || {}).text || '') : '')) return null;
      if (r.isCompactSummary) return null; // the summary the CLI writes after compacting: the "Conversation compacted" divider stands for it
      if (Array.isArray(c)) {
        if (c.some(b => b.type === 'tool_result')) {
          const events = [];
          for (const b of c) {
            if (b.type === 'tool_result' && b.tool_use_id) {
              const out = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.filter(x => x.type === 'text').map(x => x.text || '').join('\n') : '';
              const ev = { type: 'tool_done', ts, toolId: b.tool_use_id, text: capEnds(out, TL_OUT_MAX), err: !!b.is_error };
              // Pictures a call returned (a Read of a .png, a screenshot): the chat shows them small on the call's row, as the
              // Claude app does. A Read's comes from its file; a small one rides along for calls without a file (screenshots).
              const ims = Array.isArray(b.content) ? b.content.filter(x => x && x.type === 'image' && x.source) : [];
              if (ims.length) {
                ev.img = ims.length;
                const small = ims.filter(x => x.source.type === 'base64' && (x.source.data || '').length <= TL_THUMB_MAX).slice(0, 3).map(x => `data:${x.source.media_type || 'image/png'};base64,${x.source.data}`);
                if (small.length) ev.imgs = small;
              }
              // A background shell (started there, or moved there when it hit its timeout): its task id and output file.
              const bg = /(?:running in background with ID: |moved to the background \(ID: )(\w+)\)?\. Output is being written to: (.+?\.output)/.exec(out);
              if (bg) { ev.bgId = bg[1]; ev.bgOut = bg[2]; }
              const mon = /^Monitor started \(task (\w+)/.exec(out); // a Monitor watch: runs until its task-notification with a <status>
              if (mon) ev.monId = mon[1];
              const exp = mon && /expires in (\d+)([smh])\b/.exec(out); // over by then, even if that notice is lost
              if (exp && ts) ev.monUntil = Date.parse(ts) + exp[1] * { s: 1e3, m: 6e4, h: 36e5 }[exp[2]] + 6e4;
              const art = /https:\/\/claude\.ai\/[\w/.-]*artifact\/[\w-]+/.exec(out); // a published Artifact's page
              if (art && !b.is_error) ev.artifactUrl = art[0]; // a refused publish names the artifact it could not update
              const ag = /agentId: (\w+)/.exec(out); // an Agent call's subagent, for its steps
              if (ag) ev.agentId = ag[1];
              events.push(ev);
            }
          }
          return events.length ? events : null;
        }
        return promptEvents(ts, c, isSystemMessage);
      }
      if (typeof c === 'string' && c.trim()) return promptEvents(ts, [{ type: 'text', text: c }], isSystemMessage);
    }
    // A message typed while the agent was working: delivered mid-turn as an attachment, not a user record.
    // With images pasted, its prompt is a list of blocks (text and images), like a user record's content.
    // Any shape, any sender: text, a list of blocks, or an object holding either. System notes still drop out in promptEvents.
    if (r.type === 'attachment' && r.attachment?.type === 'queued_command' && r.attachment.origin?.kind !== 'agent') { // what the agent queues for itself isn't yours
      let p = r.attachment.prompt; if (p && !Array.isArray(p) && typeof p === 'object') p = p.content ?? p.text ?? '';
      const blocks = typeof p === 'string' ? [{ type: 'text', text: p }] : Array.isArray(p) ? p.map(b => typeof b === 'string' ? { type: 'text', text: b } : b).filter(b => b && typeof b === 'object') : [];
      const evs = blocks.length ? promptEvents(ts, blocks, isSystemMessage) : null;
      if (evs) for (const e of evs) e.mid = true; // it joins the running turn, it doesn't start one
      return evs;
    }
    // A message typed while the agent works waits in the CLI's queue (shown under the transcript) until it's delivered:
    // enqueue adds it, dequeue takes the oldest, remove takes it by its text. System notes queue too (kept, marked, so
    // the order holds).
    if (r.type === 'queue-operation' && /^(enqueue|dequeue|remove|popAll)$/.test(r.operation)) { // popAll: ↑ pulled the whole queue back into the box (a cancel)
      const text = typeof r.content === 'string' ? r.content : '';
      return [{ type: 'queue', ts, op: r.operation, text: cap(text, TL_TEXT_MAX), sys: !text || isSystemMessage(text.trim()) }];
    }
    // The CLI's permission mode (bypass / accept edits / plan / ask), for the Chat view's mode chip.
    if (r.type === 'permission-mode' && typeof r.permissionMode === 'string') return [{ type: 'mode', ts, mode: r.permissionMode }];
    if (r.type === 'system' && r.subtype === 'compact_boundary') return [{ type: 'compact', ts }];
    // A local command (/rename, /resume…): the CLI prints its line and, under it, its output ("⎿ Session renamed to: x").
    if (r.type === 'system' && r.subtype === 'local_command' && typeof r.content === 'string') {
      const out = stdoutNote(r.content, ts); if (out !== undefined) return out;
      return promptEvents(ts, [{ type: 'text', text: r.content }], isSystemMessage);
    }
    // Lines the CLI prints between turns: its "※ recap:", a notice ("Compacted while idle…", "x is idle"), and what a
    // compaction put back ("⎿ Read file (n lines)", "⎿ Skills restored (…)").
    if (r.type === 'system' && r.subtype === 'away_summary' && r.content) return [{ type: 'note', ts, kind: 'recap', text: cap(String(r.content), 2000) }];
    if (r.type === 'system' && r.subtype === 'informational' && r.content) return [{ type: 'note', ts, ...(r.level === 'warning' ? { kind: 'warn' } : {}), text: cap(String(r.content), 2000) }]; // a warning: the CLI's yellow ● line, in full
    // "/remote-control is active · …": the CLI shows only the newest one, under the transcript (chat-ui keeps the last).
    if (r.type === 'system' && r.subtype === 'bridge_status' && r.content) return [{ type: 'note', ts, kind: 'bridge', text: cap(String(r.content), 400) }];
    if (r.type === 'attachment' && r.attachment?.type === 'file' && r.attachment.displayPath) { const n = r.attachment.content?.file?.numLines; return [{ type: 'note', ts, kind: 'sub', text: `Read ${r.attachment.displayPath}${n ? ` (${n} lines)` : ''}` }]; }
    // Skills that came or changed mid-session (a new login's, a plugin's): the CLI prints "⎿ 14 skills available"; not for the first listing.
    if (r.type === 'attachment' && r.attachment?.type === 'skill_listing' && !r.attachment.isInitial && r.attachment.skillCount > 0) { const n = r.attachment.skillCount; return [{ type: 'note', ts, kind: 'sub', text: `${n} skill${n === 1 ? '' : 's'} available` }]; }
    if (r.type === 'attachment' && r.attachment?.type === 'invoked_skills' && r.attachment.skills?.length) return [{ type: 'note', ts, kind: 'sub', text: `Skills restored (${r.attachment.skills.map(s => s.name).join(', ')})` }];
    // After a compaction, a background shell or agent still going: the CLI prints "Task "x" still running in background".
    if (r.type === 'attachment' && r.attachment?.type === 'task_status' && r.attachment.status === 'running' && r.attachment.description) return [{ type: 'note', ts, text: `Task "${cap(String(r.attachment.description), 400)}" still running in background` }];
    if (r.type === 'system' && r.subtype === 'turn_duration') {
      return [{ type: 'turn', ts, text: `Turn completed (${Math.round((r.durationMs || 0) / 1000)}s)`, ms: r.durationMs || 0 }];
    }
    if (r.type === 'progress' && r.data?.type === 'agent_progress') {
      const msg = r.data.message;
      if (msg?.type === 'assistant' && Array.isArray(msg.message?.content)) {
        for (const b of msg.message.content) {
          if (b.type === 'tool_use') return [{ type: 'subtask', ts, name: b.name, text: fmtTool(b.name || '', b.input || {}) }];
        }
      }
    }
  } catch {}
  return null;
}

// A message you took back (Esc) or rewound past stays in the transcript, on a branch off the conversation.
// The CLI shows only the branch that leads to the newest message: drop each prompt off that path, and all that followed it.
// Tool results off the path stay (parallel tool calls branch too); only a typed prompt starts an abandoned branch.
const isPromptRec = (r) => r.type === 'user' && !r.isMeta && !(Array.isArray(r.message?.content) && r.message.content.some(b => b.type === 'tool_result'));
// Also the earlier versions of a message: each branch you left (an edit, a rewind) that got a reply, as its lines, keyed
// by the uuid of the message on the path that took its place (the one with the same parent). { lines, alts: Map }.
function branches(lines) {
  const recs = lines.map(l => { try { return JSON.parse(l); } catch { return null; } });
  const by = new Map(); let leaf = null;
  for (const r of recs) if (r && r.uuid && !r.isSidechain) { by.set(r.uuid, r); if (r.type === 'user' || r.type === 'assistant') leaf = r; }
  if (!leaf) return { lines, alts: new Map() };
  const path = new Set();
  for (let r = leaf; r && !path.has(r.uuid); r = by.get(r.parentUuid || r.logicalParentUuid)) path.add(r.uuid);
  const drop = new Map(), byRoot = new Map(), answered = new Set(); // dropped uuid → the abandoned prompt that started its branch
  recs.forEach((r, i) => {
    if (!r || !r.uuid || r.isSidechain || path.has(r.uuid)) return;
    const root = drop.get(r.parentUuid) || (path.has(r.parentUuid) && isPromptRec(r) ? r.uuid : null); if (!root) return;
    drop.set(r.uuid, root); (byRoot.get(root) || byRoot.set(root, []).get(root)).push(lines[i]);
    if (r.type === 'assistant') answered.add(root);
  });
  if (!drop.size) return { lines, alts: new Map() };
  const sib = new Map(); for (const r of recs) if (r && path.has(r.uuid) && isPromptRec(r) && r.parentUuid) sib.set(r.parentUuid, r.uuid);
  const alts = new Map();
  for (const [k, ls] of byRoot) { const to = answered.has(k) && sib.get(by.get(k).parentUuid); if (to) (alts.get(to) || alts.set(to, []).get(to)).push(ls.slice(0, 400)); }
  return { lines: lines.filter((l, i) => !(recs[i] && drop.has(recs[i].uuid))), alts };
}
const activeLines = (lines) => branches(lines).lines;

// One API reply is written as several records (thinking, text, each tool call), each repeating the reply's usage:
// counted once per message id. Returns the usage to add, or null.
function freshUsage(msg, seen) {
  const u = msg && msg.usage; if (!u) return null;
  if (msg.id) { if (seen.has(msg.id)) return null; seen.add(msg.id); }
  return u;
}

// Where the live watcher has read a transcript up to (its partial last line excluded): a full read stops there.
function watchedEnd(size, fileOffset, lineBuffer) {
  if (!(fileOffset > 0) || fileOffset > size) return size;
  return Math.max(0, fileOffset - Buffer.byteLength(lineBuffer || ''));
}

// A transcript line that shows the CLI really running a conversation. A resume that dies on start still writes its
// bookkeeping first (bridge-session, bridge_status, history-suppression), which must not read as "it's back".
function isLiveLine(line) {
  try { const t = JSON.parse(line).type; return t === 'user' || t === 'assistant' || t === 'progress' || t === 'attachment'; } catch { return false; }
}

// A spinner line that ends the turn ("Cogitated for 3m 13s"): the verb itself is "<Verb> for <time>". A live line's
// "(4s · ↓ 83 tokens · thought for 1s)" holds "for 1s" too, but inside its parens, so it is still working.
const spinnerDone = (text) => /^[^(]*\bfor\s+\d+[smh]/i.test(text);

module.exports = { spinnerDone, parseLineForTimeline, isLiveLine, isNarration, toolArgs, activeLines, branches, isPromptRec, freshUsage, watchedEnd };
