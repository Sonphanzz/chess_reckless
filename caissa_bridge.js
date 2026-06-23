const http = require('http');
const { spawn } = require('child_process');

const HOST = '127.0.0.1';
const PORT = 17364;
const ENGINE_PATH = process.env.CAISSA_PATH || 'D:\\caissa-facebook-tampermonkey\\reckless-windows-avx2.exe';
const ENGINE_THREADS = Number(process.env.CAISSA_THREADS || 4);
const ENGINE_HASH_MB = Number(process.env.CAISSA_HASH_MB || 256);

let engine = null;
let ready = false;
let buffer = [];
let queue = Promise.resolve();

function startEngine() {
  if (engine) return;

  engine = spawn(ENGINE_PATH, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  engine.stdout.setEncoding('utf8');
  engine.stderr.setEncoding('utf8');

  engine.stdout.on('data', chunk => {
    for (const line of chunk.split(/\r?\n/)) {
      if (line.trim()) buffer.push(line.trim());
    }
  });

  engine.stderr.on('data', chunk => {
    if (chunk.trim()) console.error('[caissa]', chunk.trim());
  });

  engine.on('exit', code => {
    console.error(`[caissa] exited ${code}`);
    engine = null;
    ready = false;
  });
}

function write(line) {
  startEngine();
  engine.stdin.write(`${line}\n`);
}

function waitFor(predicate, timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const index = buffer.findIndex(predicate);
      if (index >= 0) {
        const lines = buffer.splice(0, index + 1);
        resolve(lines);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error('engine timeout'));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

async function ensureReady() {
  startEngine();
  if (ready) return;
  buffer = [];
  write('uci');
  await waitFor(line => line === 'uciok');
  write(`setoption name Threads value ${ENGINE_THREADS}`);
  write(`setoption name Hash value ${ENGINE_HASH_MB}`);
  write('isready');
  await waitFor(line => line === 'readyok');
  ready = true;
}

async function bestMove(fen, options = {}) {
  return queue = queue.then(async () => {
    await ensureReady();
    const depth = Number(options.depth || 18);
    const movetime = Number(options.movetime || 0);
    const wtime = Number(options.wtime || 0);
    const btime = Number(options.btime || 0);
    const winc = Number(options.winc || 0);
    const binc = Number(options.binc || 0);
    const useClock = wtime > 0 && btime > 0;
    const goCommand = useClock
      ? `go wtime ${Math.max(1, Math.floor(wtime))} btime ${Math.max(1, Math.floor(btime))} winc ${Math.max(0, Math.floor(winc))} binc ${Math.max(0, Math.floor(binc))}`
      : (movetime > 0 ? `go movetime ${movetime}` : `go depth ${depth}`);
    const waitTimeout = useClock
      ? Math.max(15000, Math.min(Math.max(wtime, btime) + 5000, 310000))
      : Math.max(15000, movetime + 5000);
    console.log(`[request] ${goCommand} fen=${fen}`);

    buffer = [];
    write('ucinewgame');
    write(`position fen ${fen}`);
    write(goCommand);

    const lines = await waitFor(line => line.startsWith('bestmove'), waitTimeout);
    const best = lines.find(line => line.startsWith('bestmove')) || '';
    const match = best.match(/^bestmove\s+(\S+)/);
    if (!match || match[1] === '(none)') throw new Error('no bestmove');

    const pvLine = [...lines].reverse().find(line => /\bpv\b/.test(line)) || '';
    const scoreLine = [...lines].reverse().find(line => /\bscore\b/.test(line)) || '';
    const result = {
      bestmove: match[1],
      ponder: (best.match(/\bponder\s+(\S+)/) || [])[1] || null,
      pv: (pvLine.match(/\bpv\s+(.+)$/) || [])[1] || match[1],
      score: (scoreLine.match(/\bscore\s+(cp|mate)\s+(-?\d+)/) || []).slice(1)
    };
    console.log(`[bestmove] ${result.bestmove} ${result.score.join(' ')}`);
    return result;
  });
}

function send(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    send(res, 200, { ok: true });
    return;
  }

  if (req.method === 'GET' && req.url === '/health') {
    send(res, 200, { ok: true, engine: ENGINE_PATH, ready });
    return;
  }

  if (req.method === 'POST' && req.url === '/bestmove') {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      try {
        const data = JSON.parse(body || '{}');
        if (!data.fen) throw new Error('missing fen');
        const result = await bestMove(data.fen, data);
        send(res, 200, { ok: true, ...result });
      } catch (error) {
        send(res, 500, { ok: false, error: error.message });
      }
    });
    return;
  }

  send(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`Caissa bridge listening on http://${HOST}:${PORT}`);
  console.log(`Engine: ${ENGINE_PATH}`);
  console.log(`Config: Threads=${ENGINE_THREADS} Hash=${ENGINE_HASH_MB}MB`);
});

process.on('SIGINT', () => {
  try {
    if (engine) {
      write('quit');
      engine.kill();
    }
  } finally {
    process.exit(0);
  }
});
