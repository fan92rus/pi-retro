// Port of ReLampa.Torrent.TitleEmbedding.WinzTokenizer (commit 498b47d).
// Golden contract: test/fixtures/winzling-golden.json tokenOracle (657 strings).
export const BOS_ID = 2;
export const EOS_ID = 1;
export const MAX_LENGTH = 512;

const MARKER = "▁";
const UNKNOWN_TOKEN = "<unk>";

const pairKey = (a, b) => JSON.stringify([a, b]);
const byteToken = (byte) => `<0x${byte.toString(16).toUpperCase().padStart(2, "0")}>`;
const codePoints = (value) => Array.from(value);

export function normalizeWinzling(input) {
  const out = [];
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i];
    if (c === " ") {
      out.push(MARKER);
      continue;
    }
    out.push(c);
    if (c === "\n" && i + 1 < input.length) {
      const next = input[i + 1] === " " ? MARKER : input[i + 1];
      if (next !== MARKER) out.push(MARKER);
    }
  }
  const joined = out.join("");
  return joined.length === 0 || joined[0] !== MARKER ? MARKER + joined : joined;
}

export function createWinzTokenizer(vocab, merges) {
  const tokenToId = vocab?.model?.vocab ?? vocab;
  if (!tokenToId || typeof tokenToId !== "object") throw new Error("invalid Winzling vocab");

  const mergeRanks = new Map();
  const mergeList = Array.isArray(merges) ? merges : merges?.merges;
  if (!Array.isArray(mergeList)) throw new Error("invalid Winzling merges");
  for (let rank = 0; rank < mergeList.length; rank += 1) {
    const pair = mergeList[rank];
    const [left, right] = Array.isArray(pair) ? pair : String(pair).split(" ");
    const key = pairKey(left, right);
    if (!mergeRanks.has(key)) mergeRanks.set(key, rank);
  }

  const inVocabCodePoints = new Set();
  for (const token of Object.keys(tokenToId)) {
    if (codePoints(token).length === 1) inVocabCodePoints.add(token);
  }
  const unknownId = tokenToId[UNKNOWN_TOKEN] ?? 3;

  function bpe(piece) {
    let tokens = codePoints(piece);
    while (tokens.length > 1) {
      let bestRank = Number.POSITIVE_INFINITY;
      let bestIndex = -1;
      for (let i = 0; i + 1 < tokens.length; i += 1) {
        const rank = mergeRanks.get(pairKey(tokens[i], tokens[i + 1]));
        if (rank !== undefined && rank < bestRank) {
          bestRank = rank;
          bestIndex = i;
        }
      }
      if (bestIndex < 0) break;
      const target = pairKey(tokens[bestIndex], tokens[bestIndex + 1]);
      const next = [];
      for (let i = 0; i < tokens.length;) {
        if (i + 1 < tokens.length && pairKey(tokens[i], tokens[i + 1]) === target) {
          next.push(tokens[i] + tokens[i + 1]);
          i += 2;
        } else {
          next.push(tokens[i]);
          i += 1;
        }
      }
      tokens = next;
    }
    return tokens.map((token) => tokenToId[token] ?? unknownId);
  }

  function encodeWithoutWrapper(input) {
    const normalized = normalizeWinzling(input);
    const ids = [];
    let run = "";
    const flush = () => {
      if (run.length === 0) return;
      ids.push(...bpe(run));
      run = "";
    };
    for (const ch of normalized) {
      if (inVocabCodePoints.has(ch)) {
        run += ch;
        continue;
      }
      flush();
      for (const byte of Buffer.from(ch, "utf8")) {
        ids.push(tokenToId[byteToken(byte)] ?? unknownId);
      }
    }
    flush();
    return ids;
  }

  function encode(input) {
    const ids = encodeWithoutWrapper(input);
    const room = MAX_LENGTH - 2;
    return [BOS_ID, ...ids.slice(0, room), EOS_ID];
  }

  return { encode, encodeWithoutWrapper, normalize: normalizeWinzling };
}
