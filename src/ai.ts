import { Chess, validateFen, type Square } from 'chess.js';
import { fen, finishRepetition, fogVisibility, legalMoves, other, pseudoMoves, square, transition, uci, type Game, type Move, type Color, type Kind } from './game';
import { needsEngineBan, rulesFor } from './drawback-state';
import { defended, preview } from './drawback-helpers';

export interface EnginePort {
  postMessage(message: string): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export class StockfishClient {
  private port: EnginePort;
  private pending: { accept: (line: string) => boolean; resolve: (line: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private ready: Promise<void>;
  private disposed = false;
  constructor(port: EnginePort = new Worker(`${import.meta.env.BASE_URL}engine/stockfish.js`)) {
    this.port = port;
    port.onmessage = event => {
      for (const line of String(event.data).split('\n')) {
        const request = this.pending;
        if (request?.accept(line)) {
          clearTimeout(request.timer);
          this.pending = null;
          request.resolve(line);
        }
      }
    };
    port.onerror = event => this.fail(new Error(event.message || 'Stockfish worker failed to load.'));
    this.ready = this.initialize();
    // Keep an early worker failure handled until the first move awaits initialization.
    void this.ready.catch(() => undefined);
  }
  private fail(error: Error) {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = null;
    }
  }
  private wait(command: string, accept: (line: string) => boolean, timeout = 15000): Promise<string> {
    if (this.disposed) return Promise.reject(new Error('Engine has been stopped.'));
    if (this.pending) return Promise.reject(new Error('Engine request already in progress.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error('Stockfish timed out. Variant engine is available instead.'));
      }, timeout);
      this.pending = { accept, resolve, reject, timer };
      this.port.postMessage(command);
    });
  }
  private async initialize() {
    await this.wait('uci', line => line.trim() === 'uciok');
    this.port.postMessage('setoption name Hash value 16');
    await this.wait('isready', line => line.trim() === 'readyok');
  }
  async choose(g: Game, roots: Move[], milliseconds: number): Promise<Move> {
    await this.ready;
    this.port.postMessage(`position fen ${fen(g)}`);
    const line = await this.wait(`go movetime ${milliseconds} searchmoves ${roots.map(uci).join(' ')}`,
      text => text.startsWith('bestmove '), milliseconds + 10000);
    const token = line.split(/\s+/)[1];
    const move = roots.find(m => uci(m) === token);
    if (!move) throw new Error(`Stockfish returned an unapproved move: ${token}`);
    return move;
  }
  dispose() {
    this.disposed = true;
    this.fail(new Error('Engine stopped.'));
    this.port.terminate();
  }
}

export function stockfishRoots(g: Game): Move[] {
  if (g.drawbacks[g.turn] === 'fog') return [];
  if (g.drawbacks[g.turn] === 'drag' || g.drawbacks[g.turn] === 'shapeshifter') return [];
  const position = fen(g);
  if (!validateFen(position).ok) return [];
  const chess = new Chess(position);
  const enemyKing = g.board.findIndex(p => p?.kind === 'k' && p.color === other(g.turn));
  // Stockfish cannot safely search a position where the non-moving king is attacked.
  if (enemyKing < 0 || chess.isAttacked(square(enemyKing) as Square, g.turn)) return [];
  const orthodox = new Set(chess.moves({ verbose: true }).map(m => m.from + m.to + (m.promotion ?? '')));
  const visible: Game = { ...g, drawbacks: { ...g.drawbacks, [other(g.turn)]: null } };
  const moves = legalMoves(g);
  const surviving = moves.filter(m => {
    const result = transition(visible, m, false).result;
    return !result || result.winner === null || result.winner === g.turn;
  });
  // Stockfish cannot see variant loss conditions. Fall back to variant search if
  // surviving moves exist only outside orthodox chess.
  return (surviving.length ? surviving : moves).filter(m => orthodox.has(uci(m)));
}

const values = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 20000 };
function evaluate(g: Game, perspective: Color): number {
  if (g.result) return g.result.winner === null ? 0 : g.result.winner === perspective ? 100000 : -100000;
  return g.board.reduce((sum, p, i) => {
    if (!p) return sum;
    const advance = p.color === 'w' ? 7 - Math.floor(i / 8) : Math.floor(i / 8);
    const center = 7 - Math.abs(3.5 - i % 8) - Math.abs(3.5 - Math.floor(i / 8));
    const score = values[p.kind] + (p.kind === 'p' ? advance * 9 : center * 4);
    return sum + (p.color === perspective ? score : -score);
  }, 0);
}
function ordered(g: Game): Move[] {
  return legalMoves(g).sort((a, b) =>
    (b.capture === undefined ? 0 : values[g.board[b.capture]!.kind]) -
    (a.capture === undefined ? 0 : values[g.board[a.capture]!.kind]));
}
export function fogSquareDanger(observed: Game, unknown: ReadonlySet<number>, at: number, remainingMaterial: number): number {
  const enemy = other(observed.turn);
  const board = [...observed.board];
  for (const square of unknown) board[square] = { color: enemy, kind: 'p' };
  const position = { ...observed, board };
  if (pseudoMoves(position, enemy).some(move => !unknown.has(move.from) && move.capture === at)) return 1;
  const advance = observed.turn === 'w' ? 7 - Math.floor(at / 8) : Math.floor(at / 8);
  const openingWeight = Math.max(0, 1 - observed.turns[observed.turn] / 29);
  let probability = 0.25 + openingWeight * (0.5 * advance / 7 - 0.2);
  // Starting-piece frequencies are priors, not knowledge of a blocker's hidden identity.
  const kinds: [Kind, number][] = [['p', 8], ['n', 2], ['b', 2], ['r', 2], ['q', 1], ['k', 1]];
  for (const square of unknown) {
    let threat = 0;
    for (const [kind, weight] of kinds) {
      board[square] = { color: enemy, kind };
      if (pseudoMoves(position, enemy).some(move => move.from === square && move.capture === at)) threat += weight / 16;
    }
    board[square] = { color: enemy, kind: 'p' };
    probability = 1 - (1 - probability) * (1 - threat);
  }
  return probability * (0.25 + 0.75 * Math.max(0, Math.min(4000, remainingMaterial)) / 4000);
}

export function fogPositionDanger(observed: Game, unknown: ReadonlySet<number>, remainingMaterial: number): number {
  return observed.board.reduce((sum, piece, at) => {
    if (!piece || piece.color !== observed.turn) return sum;
    const danger = fogSquareDanger(observed, unknown, at, remainingMaterial);
    const atRisk = danger === 1 ? values[piece.kind] : Math.min(values[piece.kind], values.q);
    return sum + danger * atRisk;
  }, 0);
}

export function fogKingExposure(observed: Game, unknown: ReadonlySet<number>): number {
  const king = observed.board.findIndex(piece => piece?.color === observed.turn && piece.kind === 'k');
  if (king < 0) return 0;
  let exposure = 0;
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) continue;
      let length = 0;
      for (let row = Math.floor(king / 8) + dr, col = king % 8 + dc;
        row >= 0 && row < 8 && col >= 0 && col < 8; row += dr, col += dc) {
        const at = row * 8 + col;
        if (unknown.has(at)) break;
        const piece = observed.board[at];
        if (piece) {
          // Visible sliding attacks are already charged by whole-position danger.
          if (piece.color !== observed.turn && (piece.kind === 'q' ||
            piece.kind === (dr !== 0 && dc !== 0 ? 'b' : 'r'))) length = 0;
          break;
        }
        length++;
      }
      const forward = dr === (observed.turn === 'w' ? -1 : 1);
      exposure += length * (forward ? 10 : 5);
    }
  }
  return exposure;
}

export function selectFogMove(scored: { move: Move; score: number }[]): Move {
  const ranked = [...scored].sort((a, b) => b.score - a.score);
  const best = ranked[0];
  if (!best) throw new Error('No legal move is available for the fog AI.');
  const threshold = best.score - Math.abs(best.score) * 0.1;
  const alternatives = ranked.slice(1).filter(candidate => candidate.score >= threshold);
  if (!alternatives.length) return best.move;
  const roll = Math.random();
  if (roll < 0.8) return best.move;
  // Shift negative scores to positive weights; zero-score ties share the remainder equally.
  const weight = (score: number) => best.score === 0 ? 1 : score + (best.score < 0 ? -2 * best.score : 0);
  const total = alternatives.reduce((sum, candidate) => sum + weight(candidate.score), 0);
  let ticket = (roll - 0.8) / 0.2 * total;
  for (const candidate of alternatives) {
    ticket -= weight(candidate.score);
    if (ticket < 0) return candidate.move;
  }
  return alternatives[alternatives.length - 1].move;
}

function fogMove(g: Game): Move {
  const { visible, occupied } = fogVisibility(g, g.turn);
  const enemy = other(g.turn);
  const state = rulesFor(g);
  const ownEvents = state.events.filter(event => event.color === g.turn);
  const movedPieces = new Set(ownEvents.flatMap(event => event.castle
    ? [event.pieceId, event.castle.rookFrom] : [event.pieceId]));
  const startingMaterial = 8 * values.p + 2 * (values.n + values.b + values.r) + values.q;
  const capturedMaterial = ownEvents.reduce((sum, event) =>
    sum + (event.capture !== undefined && event.captured && event.captured !== 'k'
      ? values[event.captured] : 0), 0);
  const observed: Game = {
    ...g, board: g.board.map((piece, at) => visible.has(at) ? piece : null),
    drawbacks: { ...g.drawbacks, [enemy]: null },
  };
  const dangerBefore = fogPositionDanger(observed, occupied, Math.max(0, startingMaterial - capturedMaterial));
  const exposureBefore = fogKingExposure(observed, occupied);
  const scored: { move: Move; score: number }[] = [];
  for (const move of legalMoves(g)) {
    const piece = g.board[move.from]!;
    const captured = move.capture !== undefined && visible.has(move.capture) ? g.board[move.capture] : null;
    if (captured?.kind === 'k') return move;
    const next = preview(observed, move);
    const unknown = new Set(occupied);
    if (move.capture !== undefined) unknown.delete(move.capture);
    const materialLeft = Math.max(0, startingMaterial - capturedMaterial - (captured ? values[captured.kind] : 0));
    const safetyImprovement = dangerBefore - fogPositionDanger(next, unknown, materialLeft);
    const shieldImprovement = Math.max(-30, Math.min(30, exposureBefore - fogKingExposure(next, unknown))) *
      0.2 * materialLeft / startingMaterial;
    const supportBoard = [...next.board];
    for (const square of unknown) supportBoard[square] = { color: enemy, kind: 'p' };
    const supported = defended({ ...next, board: supportBoard }, move.to, g.turn);
    const row = Math.floor(move.to / 8), col = move.to % 8;
    const advance = g.turn === 'w' ? 7 - row : row;
    let captureScore = 0;
    if (captured) {
      captureScore = values[captured.kind];
    }
    const developing = piece.kind !== 'k' && !movedPieces.has(state.pieces[move.from]?.id ?? move.from);
    const developmentBonus = developing ? piece.kind === 'n' || piece.kind === 'b' ? 100 : 30 : 0;
    const openFileBonus = piece.kind === 'r' && supported &&
      !next.board.some((occupant, at) => at % 8 === col && occupant?.color === g.turn && occupant.kind === 'p') ? 20 : 0;
    const score = captureScore + safetyImprovement + shieldImprovement + (supported ? 40 : 0) + openFileBonus + developmentBonus + (move.castle ? 60 : 0) +
      (move.promotion ? values[move.promotion] : 0) +
      (piece.kind === 'p' ? advance * 9 : 0) +
      (7 - Math.abs(3.5 - col) - Math.abs(3.5 - row)) * 4;
    scored.push({ move, score });
  }
  return selectFogMove(scored);
}

export function variantMove(g: Game, depth = 2): Move {
  if (g.drawbacks[g.turn] === 'fog') return fogMove(g);
  const perspective = g.turn;
  // The AI knows only its own drawback, even though both are stored on this device.
  const visible: Game = { ...g, drawbacks: { ...g.drawbacks, [other(perspective)]: null } };
  function search(state: Game, remaining: number, alpha: number, beta: number): number {
    if (!remaining || state.result) return evaluate(state, perspective);
    if (needsEngineBan(state)) state = { ...state, drawbacks: { ...state.drawbacks, [state.turn]: null } };
    const moves = ordered(state);
    if (!moves.length) return state.turn === perspective ? -100000 : 100000;
    const maximize = state.turn === perspective;
    let best = maximize ? -Infinity : Infinity;
    for (const m of moves) {
      const score = search(transition(state, m, false), remaining - 1, alpha, beta);
      best = maximize ? Math.max(best, score) : Math.min(best, score);
      if (maximize) alpha = Math.max(alpha, best);
      else beta = Math.min(beta, best);
      if (beta <= alpha) break;
    }
    return best;
  }
  let best: Move | undefined, score = -Infinity;
  for (const m of ordered(g)) {
    const candidate = search(transition(visible, m, false), depth - 1, -Infinity, Infinity);
    if (candidate > score) { score = candidate; best = m; }
  }
  if (!best) throw new Error('No legal move is available for the AI.');
  return best;
}

export async function chooseAI(g: Game, client: StockfishClient, milliseconds = 400):
  Promise<{ move: Move; source: string; warning?: string }> {
  if (g.drawbacks[g.turn] === 'fog') return { move: fogMove(g), source: 'Variant engine · fog-limited view' };
  const moves = legalMoves(g);
  const win = moves.find(m => m.capture !== undefined && g.board[m.capture]?.kind === 'k');
  if (win) return { move: win, source: 'Variant engine · king capture' };
  const roots = stockfishRoots(g);
  if (!roots.length) return { move: variantMove(g), source: 'Variant engine · non-standard position' };
  try {
    return { move: await client.choose(g, roots, milliseconds), source: 'Stockfish 19 · constrained search' };
  } catch (error) {
    const warning = error instanceof Error ? error.message : String(error);
    console.error('Stockfish unavailable:', error);
    return { move: variantMove(g), source: 'Variant engine · Stockfish unavailable', warning };
  }

}

export async function resolveEngineBan(g: Game, client: StockfishClient, milliseconds = 400):
  Promise<{ game: Game; source: string; warning?: string }> {
  if (!needsEngineBan(g)) return { game: g, source: 'Move restriction ready' };
  const unrestricted = { ...g, drawbacks: { ...g.drawbacks, [g.turn]: null } };
  if (legalMoves(unrestricted).length === 0) {
    return {
      game: { ...g, result: { winner: other(g.turn), reason: 'Ichthyophobe: no legal moves remain' } },
      source: 'Variant engine · no legal moves',
    };
  }
  const result = await chooseAI(unrestricted, client, milliseconds);
  const state = rulesFor(g);
  const next = {
    ...g, rules: { ...state, engineBans: { ...state.engineBans, [g.turns.w + g.turns.b]: uci(result.move) } },
  };
  if (legalMoves(next).length === 0) next.result = { winner: other(g.turn), reason: 'Ichthyophobe: no legal moves remain' };
  return {
    game: finishRepetition(next), source: `Ichthyophobe · ${result.source}`,
    warning: result.warning ?? (result.source.startsWith('Stockfish') ? undefined :
      'Ichthyophobe uses the variant engine in positions Stockfish cannot analyze safely.'),
  };
}
