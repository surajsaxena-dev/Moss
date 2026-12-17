// The conditions that extensions put on their commands ("when"): editorLangId == python && !inDebugMode.
'use strict';

const TOKEN = /\s*(?:(\|\||&&|==|===|!=|!==|=~|<=|>=|<|>|!|\(|\))|(\/(?:\\.|[^/\\])+\/[a-z]*)|'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|([^\s()!=<>&|'"]+))/y;

function read(text) {
  const out = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const m = TOKEN.exec(text);
    if (!m) {
      if (!text.slice(out.at)?.trim()) break;
      throw new Error(`Cannot read the condition ${text}`);
    }
    out.at = TOKEN.lastIndex;
    if (m[1]) out.push({ op: m[1] });
    else if (m[2]) out.push({ re: m[2] });
    else out.push({ word: m[3] ?? m[4] ?? m[5], quoted: m[3] !== undefined || m[4] !== undefined });
  }
  return out;
}

/** Is the condition true with these values? One that cannot be read is false. */
function holds(text, value) {
  if (!text) return true;
  try {
    const t = read(text);
    let i = 0;
    const same = (a, b) => String(a ?? '') === String(b ?? '') || (b === 'true' && a === true) || (b === 'false' && (a === false || a === undefined));
    const primary = () => {
      const x = t[i++];
      if (x?.op === '!') return !primary();
      if (x?.op === '(') {
        const v = or();
        i++;
        return v;
      }
      if (!x || x.op) throw new Error('condition');
      const left = x.quoted ? x.word : x.word === 'true' ? true : x.word === 'false' ? false : value(x.word);
      const op = t[i]?.op ?? t[i]?.word;
      if (['==', '===', '!=', '!==', '<', '>', '<=', '>='].includes(op)) {
        i++;
        const b = t[i++];
        const right = b.word ?? b.re;
        if (op.startsWith('==')) return same(left, right);
        if (op.startsWith('!=')) return !same(left, right);
        const [a, c] = [Number(left), Number(right)];
        return op === '<' ? a < c : op === '>' ? a > c : op === '<=' ? a <= c : a >= c;
      }
      if (op === '=~') {
        i++;
        const m = /^\/(.*)\/([a-z]*)$/s.exec(t[i++].re ?? '');
        return Boolean(m && new RegExp(m[1], m[2]).test(String(left ?? '')));
      }
      if (op === 'in' || (op === 'not' && t[i + 1]?.word === 'in')) {
        i += op === 'in' ? 1 : 2;
        const list = value(t[i++].word);
        const has = Array.isArray(list) ? list.includes(left) : list && typeof list === 'object' ? Object.hasOwn(list, left) : false;
        return op === 'in' ? has : !has;
      }
      return Boolean(left) && left !== 'false';
    };
    const and = () => {
      let v = primary();
      while (t[i]?.op === '&&') {
        i++;
        v = primary() && v;
      }
      return v;
    };
    const or = () => {
      let v = and();
      while (t[i]?.op === '||') {
        i++;
        v = and() || v;
      }
      return v;
    };
    return or();
  } catch {
    return false;
  }
}

module.exports = { holds };
