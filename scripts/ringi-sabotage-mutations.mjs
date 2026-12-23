// The planted bugs of ringi sabotage (scripts/ringi-sabotage.mjs): pure
// functions that find the places for a small bug in the changed lines of a
// JavaScript or TypeScript file, choose some of them and apply one. No file,
// process or clock is used here: the same input gives the same bugs.
//
// The runner has no parser, so a small scanner splits a file into tokens and
// steps over comments, strings, templates, regular expressions and JSX tags
// and text. It never guesses: a file with a place that can be read in two
// ways (for example a slash after a closing brace: a division or a regular
// expression) is not used at all, and an operator whose role is not certain
// (a type or a value) is skipped.
import { createHash } from 'node:crypto';

export const MUTATION_KINDS = Object.freeze([
  'boundary',
  'equality',
  'logic',
  'boolean',
  'await',
  'guard',
]);

const SWAPS = new Map([
  ['<', ['boundary', '<=']],
  ['<=', ['boundary', '<']],
  ['>', ['boundary', '>=']],
  ['>=', ['boundary', '>']],
  ['===', ['equality', '!==']],
  ['!==', ['equality', '===']],
  ['&&', ['logic', '||']],
  ['||', ['logic', '&&']],
  ['true', ['boolean', 'false']],
  ['false', ['boolean', 'true']],
]);

const TEST_DIRECTORIES = new Set(['test', 'tests', '__tests__']);

// *.test.*, *.spec.* or any file in a directory test, tests or __tests__.
export function isTestFile(path) {
  const segments = path.split('/');
  const name = segments.pop();
  return (
    /\.(?:test|spec)\./.test(name) ||
    segments.some((segment) => TEST_DIRECTORIES.has(segment))
  );
}

// A JavaScript or TypeScript file that is neither a test nor a declaration.
export function isMutationSource(path) {
  const name = path.split('/').pop();
  return (
    /\.(?:[cm]?[jt]s|[jt]sx)$/.test(name) &&
    !/\.d\.(?:.+\.)?[cm]?ts$/.test(name) &&
    !isTestFile(path)
  );
}

// The file cannot be read with certainty: no bug is planted in it.
class Unreadable extends Error {}

const WORD = /[\p{ID_Start}$_#][\p{ID_Continue}$\u200c\u200d]*/uy;
const NUMBER =
  /(?:0[xX][\da-fA-F_]+|0[bBoO][0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/y;
const STRING = /'(?:\\(?:\r\n|[^])|[^'\\\r\n])*'|"(?:\\(?:\r\n|[^])|[^"\\\r\n])*"/y;
const REGEX =
  /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[A-Za-z]*/y;
const TRIVIA = /(?:\s|\/\/[^\r\n\u2028\u2029]*|\/\*[^]*?\*\/)+/uy;
const PUNCTUATION =
  /\.\.\.|\?\.(?!\d)|=>|===|!==|==|!=|\*\*=?|&&=?|\|\|=?|\?\?=?|\+\+|--|>>>=?|>>=?|<<=?|[-+*/%&|^<>]=|[-+*/%&|^<>=!~?:;,.@()[\]{}]/y;
const JSX_NAME = /[\p{ID_Start}$_][\p{ID_Continue}$\-.:]*/uy;

const CLOSERS = new Map([
  [')', '('],
  [']', '['],
  ['}', '{'],
]);
const CONTROL_WORDS = new Set(['if', 'while', 'for', 'with']);
// After these words an expression starts.
const EXPRESSION_WORDS = new Set([
  'return',
  'throw',
  'case',
  'default',
  'typeof',
  'instanceof',
  'in',
  'new',
  'delete',
  'void',
  'else',
  'do',
  'extends',
]);
// Words that are a keyword or a name, depending on the code around them.
const CONTEXTUAL_WORDS = new Set(['of', 'await', 'yield']);
// After these words a brace opens an object literal.
const OBJECT_WORDS = new Set([
  'return',
  'throw',
  'case',
  'default',
  'typeof',
  'in',
  'of',
  'new',
  'void',
  'await',
  'yield',
]);
const TYPE_WORDS = new Set(['as', 'satisfies', 'is', 'extends', 'implements']);

const isProperty = (token) => token?.value === '.' || token?.value === '?.';

// The tokens of a source text. A token has its text (value), type (word,
// number, string, template, regex, jsx or punctuation), index, offsets (start, end),
// newline (a line break before it) and parent (the opening bracket around
// it); an opening bracket has close (the index of its closing one) and, for
// a brace, kind (block, class, object, jsx, or unknown). ends: whether an
// operand ends with the token, undefined when that is not certain.
function tokenize(source, { jsx, typescript }) {
  const tokens = [];
  // Open brackets; the first entry is the top level of the file.
  const frames = [{ kind: 'block', ternaries: [] }];
  let at = 0;
  let newline = false;

  const read = (pattern) => {
    pattern.lastIndex = at;
    return pattern.exec(source)?.[0];
  };
  const required = (pattern) => {
    const text = read(pattern);
    if (!text) throw new Unreadable();
    return text;
  };
  const frame = () => frames.at(-1);
  const push = (type, value, ends, more = {}) => {
    const token = {
      type,
      value,
      index: tokens.length,
      start: at,
      end: at + value.length,
      newline,
      ends,
      parent: frame().token,
      ...more,
    };
    tokens.push(token);
    at = token.end;
    newline = false;
    return token;
  };
  const trivia = () => {
    const text = read(TRIVIA);
    if (!text) return;
    if (/[\r\n\u2028\u2029]/.test(text)) newline = true;
    at += text.length;
  };

  const braceKind = () => {
    const outer = frame();
    if (outer.pendingClass) {
      outer.pendingClass = false;
      return 'class';
    }
    const previous = tokens.at(-1);
    if (outer.kind === 'unknown') return 'unknown';
    if (!previous) return 'block';
    if (previous.type === 'word' && !isProperty(tokens.at(-2))) {
      if (OBJECT_WORDS.has(previous.value)) return newline ? 'unknown' : 'object';
      return TYPE_WORDS.has(previous.value) ? 'unknown' : 'block';
    }
    if (previous.type !== 'punctuation') return 'block';
    switch (previous.value) {
      case '{':
        return outer.kind === 'jsx' ? 'object' : 'block';
      case ')':
      case ']':
      case '}':
      case '>':
      case ';':
      case '=>':
        return 'block';
      case ':':
        if (previous.ternary || outer.kind === 'object') return 'object';
        return previous.label ? 'block' : 'unknown';
      case ',':
        return outer.kind === 'block' || outer.kind === 'class' ? 'unknown' : 'object';
      case '|':
      case '&':
      case '<':
        return 'unknown';
      default:
        return 'object';
    }
  };
  const open = (value, kind) => {
    const token = push('punctuation', value, false, { kind });
    frames.push({ token, kind: kind ?? value, ternaries: [] });
  };
  const close = (value) => {
    const opener = frame().token;
    if (opener?.value !== CLOSERS.get(value)) throw new Unreadable();
    frames.pop();
    opener.close = tokens.length;
    // After if (...) a statement starts, after f(...) an operand has ended.
    // A closing brace may end a block or an object.
    const ends = value === '}' ? undefined : !opener.control;
    push('punctuation', value, ends, { opener });
  };
  // The code inside a bracket that was just opened, with its closing one.
  const inside = () => {
    const depth = frames.length;
    while (frames.length >= depth) next();
  };

  const template = () => {
    const start = at;
    const count = tokens.length;
    const before = newline;
    at += 1;
    while (source[at] !== '`') {
      if (at >= source.length) throw new Unreadable();
      if (source[at] === '\\') at += 2;
      else if (source.startsWith('${', at)) {
        at += 1;
        open('{', 'jsx');
        inside();
      } else at += 1;
    }
    // The expressions in a template are stepped over with it.
    tokens.length = count;
    const end = at + 1;
    at = start;
    newline = before;
    push('template', source.slice(start, end), true);
  };

  const jsxValue = () => {
    if (source[at] === '{') {
      open('{', 'jsx');
      inside();
    } else if (source[at] === '<') element();
    else {
      // A JSX string has no escapes and may contain line breaks.
      const end = `'"`.includes(source[at]) ? source.indexOf(source[at], at + 1) : -1;
      if (end < 0) throw new Unreadable();
      at = end + 1;
    }
  };
  // A JSX element. Its tags and text give no token but a jsx token at its
  // start and its end; the code in braces is scanned as code.
  const element = () => {
    push('jsx', '<', false);
    trivia();
    const name = read(JSX_NAME) ?? '';
    at += name.length;
    for (;;) {
      trivia();
      if (name && source.startsWith('/>', at)) {
        push('jsx', '/>', true);
        return;
      }
      if (source[at] === '>') break;
      if (!name) throw new Unreadable();
      if (source[at] === '{') jsxValue();
      else {
        at += required(JSX_NAME).length;
        trivia();
        if (source[at] !== '=') continue;
        at += 1;
        trivia();
        jsxValue();
      }
    }
    at += 1;
    for (;;) {
      const character = source[at];
      if (character === undefined || character === '>' || character === '}')
        throw new Unreadable();
      if (character === '{') jsxValue();
      else if (character !== '<') at += 1;
      else {
        const start = at;
        at += 1;
        trivia();
        if (source[at] !== '/') {
          at = start;
          element();
          continue;
        }
        at += 1;
        trivia();
        if ((read(JSX_NAME) ?? '') !== name) throw new Unreadable();
        at += name.length;
        trivia();
        if (source[at] !== '>') throw new Unreadable();
        push('jsx', '>', true);
        return;
      }
    }
  };

  const word = () => {
    const value = required(WORD);
    const outer = frame();
    const property = isProperty(tokens.at(-1));
    const following = /^\s*(.?)/.exec(source.slice(at + value.length, at + value.length + 200))[1];
    if (!property && value === 'class' && !':,})=('.includes(following))
      outer.pendingClass = true;
    if (
      !property &&
      outer.kind === 'block' &&
      (value === 'case' || (value === 'default' && following === ':'))
    )
      outer.label = true;
    // A extends B ? true : false is a type.
    if (!property && value === 'extends' && !outer.pendingClass) outer.conditional = true;
    const ends =
      property || !EXPRESSION_WORDS.has(value)
        ? !property && CONTEXTUAL_WORDS.has(value)
          ? undefined
          : true
        : false;
    push('word', value, ends);
  };

  function next() {
    trivia();
    const character = source[at];
    if (character === undefined) throw new Unreadable();
    const previous = tokens.at(-1);
    const ends = previous === undefined ? false : previous.ends;
    if (character === "'" || character === '"') {
      push('string', required(STRING), true);
      return;
    }
    if (character === '`') {
      template();
      return;
    }
    const digit = /^\.?\d/.test(source.slice(at, at + 2));
    if (digit) {
      push('number', required(NUMBER), true);
      return;
    }
    if (character === '/' && ends !== true) {
      if (ends === undefined) throw new Unreadable();
      push('regex', required(REGEX), true);
      return;
    }
    if (character === '<' && jsx && ends !== true) {
      const rest = source.slice(at, at + 200);
      const tag = /^<\s*[\p{ID_Start}$_>]/u.test(rest);
      const generic =
        typescript && /^<\s*(?:const\s|[\p{ID_Continue}$]+\s*(?:,|extends\s))/u.test(rest);
      if (tag && !generic) {
        // After a closing brace: a comparison or an element.
        if (ends === undefined && !/^<\s/.test(rest)) throw new Unreadable();
        if (ends === false) {
          element();
          return;
        }
      }
    }
    if (read(WORD)) {
      word();
      return;
    }
    const value = required(PUNCTUATION);
    if (value === '(' || value === '[') {
      const control =
        value === '(' &&
        previous?.type === 'word' &&
        !isProperty(tokens.at(-2)) &&
        (CONTROL_WORDS.has(previous.value) ||
          (previous.value === 'await' && tokens.at(-2)?.value === 'for'));
      open(value);
      tokens.at(-1).control = control;
      return;
    }
    if (value === '{') {
      open(value, braceKind());
      return;
    }
    if (CLOSERS.has(value)) {
      close(value);
      return;
    }
    const outer = frame();
    if (value === '?') {
      // x?: T, (x?) and [x?, y] mark something optional.
      const optional = /^\?\s*[:),;\]=]/.test(source.slice(at, at + 200));
      const ternary = !optional && !outer.conditional;
      if (!optional) {
        outer.ternaries.push(ternary);
        outer.conditional = false;
      }
      push('punctuation', value, false, { ternary });
      return;
    }
    if (value === ':') {
      const pending = outer.ternaries.length > 0;
      const ternary = pending && outer.ternaries.pop();
      const label = !pending && outer.label === true;
      if (label) outer.label = false;
      push('punctuation', value, false, { ternary, label });
      return;
    }
    if (value === ';') outer.conditional = false;
    // x! (TypeScript) ends an operand, !x starts one; > may close type
    // arguments.
    const uncertain = value === '>' || (value === '!' && ends !== false);
    const postfix = value === '++' || value === '--';
    push('punctuation', value, uncertain ? undefined : postfix);
  }

  if (source.startsWith('#!')) at = source.search(/[\r\n]|$/);
  if (source[at] === '\ufeff') at += 1;
  trivia();
  while (at < source.length) {
    next();
    trivia();
  }
  if (frames.length !== 1) throw new Unreadable();
  return tokens;
}

const CONTINUES_AFTER = new Set([
  '=', '|', '&', '=>', ':', '?', '<', ',', '(', '.',
  'extends', 'keyof', 'typeof', 'infer', 'readonly', 'unique', 'is', 'in', 'as',
]);
const CONTINUES_BEFORE = new Set([
  '=', '|', '&', '=>', ':', '?', '<', '>', ',', '.', 'extends',
]);

// Marks the tokens of interface and type declarations: nothing in them runs.
function markTypes(tokens) {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const name = tokens[index + 1];
    if (
      token.type !== 'word' ||
      isProperty(tokens[index - 1]) ||
      name?.type !== 'word' ||
      name.newline
    )
      continue;
    let end = index + 2;
    if (token.value === 'interface') {
      while (
        end < tokens.length &&
        !(tokens[end].value === '{' && tokens[end].parent === token.parent)
      )
        end += 1;
      end = tokens[end]?.close ?? index;
    } else if (token.value === 'type' && ['=', '<'].includes(tokens[end]?.value)) {
      for (; end < tokens.length; end += 1) {
        const current = tokens[end];
        if (current.value === ';' || token.parent?.close === end) break;
        if (
          current.newline &&
          !CONTINUES_AFTER.has(tokens[end - 1].value) &&
          !CONTINUES_BEFORE.has(current.value)
        )
          break;
        if (current.close !== undefined) end = current.close;
      }
      end -= 1;
    } else continue;
    for (; index <= end; index += 1) tokens[index].inType = true;
    index -= 1;
  }
}

const ANGLES = new Map([['<', 1], ['>', -1], ['>=', -1], ['>>', -2], ['>>=', -2], ['>>>', -3]]);
const ENDS_ANGLES = new Set([';', '&&', '||', '??', '===', '!==', '==', '!=']);
const STATEMENT_WORDS = new Set([
  'const', 'let', 'var', 'return', 'throw', 'if', 'function', 'class', 'import', 'export',
]);

// Marks what may stand between the angle brackets of a type: angle on every
// token after a < that has no > yet, paired on a < and a > that may belong
// together. a < b, c > d is marked too: it cannot be told apart. Only for
// TypeScript: JavaScript has no type arguments.
function markAngles(tokens) {
  const opened = new Map();
  for (const [index, token] of tokens.entries()) {
    const { value, parent } = token;
    if (!['word', 'punctuation'].includes(token.type)) {
      token.angle = opened.get(parent)?.length > 0;
      continue;
    }
    const previous = tokens[index - 1];
    if (
      token.type === 'punctuation'
        ? ENDS_ANGLES.has(value) || token.ternary
        : STATEMENT_WORDS.has(value) &&
          !isProperty(previous) &&
          !['<', ','].includes(previous?.value)
    )
      opened.delete(parent);
    const open = opened.get(parent) ?? [];
    token.angle = open.length > 0;
    const change = token.type === 'punctuation' ? (ANGLES.get(value) ?? 0) : 0;
    if (change > 0) opened.set(parent, [...open, token]);
    for (let count = change; count < 0 && open.length > 0; count += 1) {
      open.pop().paired = true;
      token.paired = true;
    }
  }
}

const inUnknown = (token) => {
  for (let { parent } = token; parent; { parent } = parent)
    if (parent.kind === 'unknown') return true;
  return false;
};

// Only values stand next to these: no type has them.
const VALUE_OPERATORS = new Set([
  '===', '!==', '==', '!=', '&&', '||', '??', '!', '&&=', '||=', '??=',
]);
const BOOLEAN_WORDS = new Set(['return', 'case', 'default', 'yield', 'await']);
const NOT_AFTER_BOOLEAN = new Set(['|', '&', '>', '(', '=', '=>', '[', '{']);

// Whether what starts at this token is, or may be, a type: it goes outwards
// through the brackets until something shows a value or a type.
function inTypePosition(tokens, start) {
  for (let index = start; ; ) {
    const token = tokens[index];
    const previous = tokens[index - 1];
    if (token.angle || token.parent?.kind === 'unknown') return true;
    if (previous === undefined) return false;
    if (previous.type === 'word' && !isProperty(tokens[index - 2])) {
      if (TYPE_WORDS.has(previous.value)) return true;
      if (BOOLEAN_WORDS.has(previous.value)) return false;
    }
    if (previous.type === 'punctuation') {
      const { value } = previous;
      if (value === '=' || VALUE_OPERATORS.has(value)) return false;
      if (['<', '|', '&'].includes(value)) return true;
      if (value === '?' && !previous.ternary) return true;
      if (value === ':' && !previous.ternary && !previous.label) {
        // A property of an object; after its parameters, a return type.
        if (token.parent?.kind !== 'object' || tokens[index - 2]?.value === ')')
          return true;
      }
      if (value === '=>') {
        const { opener } = tokens[index - 2] ?? {};
        // The arrow of a type always follows its parameters.
        if (opener?.value !== '(') return false;
        const before = tokens[opener.index - 1];
        if (before?.value === '>' || before?.value === 'new') return true;
        index = before?.value === 'async' ? before.index : opener.index;
        continue;
      }
    }
    const { parent } = token;
    if (parent === undefined || ['block', 'class', 'jsx'].includes(parent.kind)) return false;
    const before = tokens[parent.index - 1];
    // The arguments of a call, a condition or parameters.
    if (parent.value === '(' && before && before.ends !== false) return false;
    // T[true]: a type, or a value that is rare enough to skip.
    if (
      parent.value === '[' &&
      before &&
      before.ends !== false &&
      !CONTEXTUAL_WORDS.has(before.value)
    )
      return true;
    index = parent.index;
  }
}

// Whether true or false at this place is a value: not a type, not a name.
function isBooleanValue(tokens, index) {
  const token = tokens[index];
  const previous = tokens[index - 1];
  const following = tokens[index + 1];
  if (!previous || inUnknown(token) || NOT_AFTER_BOOLEAN.has(following?.value))
    return false;
  if (following?.value === ':' && !following.ternary && !following.label) return false;
  if (previous.type === 'word')
    return BOOLEAN_WORDS.has(previous.value) && !isProperty(tokens[index - 2]);
  if (previous.type !== 'punctuation') return false;
  if (VALUE_OPERATORS.has(previous.value)) return true;
  if (previous.value === '{') return previous.kind === 'jsx';
  if (previous.value === ',' && !['(', '['].includes(token.parent?.value)) return false;
  return (
    ['=', '(', '[', ',', '?', ':', '=>'].includes(previous.value) &&
    !inTypePosition(tokens, index)
  );
}

const OPERAND_STARTS = new Set(['(', '[', '-', '+', '!', '~', '++', '--']);

// Whether < or > at this place compares two values. Spaces on both sides
// keep JSX and most type arguments out; a pair of < and > is skipped.
function isComparison(source, tokens, index) {
  const token = tokens[index];
  const previous = tokens[index - 1];
  const following = tokens[index + 1];
  const space = (character) => character === ' ' || character === '\t';
  return (
    space(source[token.start - 1]) &&
    space(source[token.end]) &&
    !token.newline &&
    !token.paired &&
    previous !== undefined &&
    (previous.type !== 'punctuation' || [')', ']'].includes(previous.value)) &&
    following !== undefined &&
    !following.newline &&
    (following.type !== 'punctuation' || OPERAND_STARTS.has(following.value))
  );
}

const NOT_AFTER_AWAIT = new Set(['function', 'class', 'async', 'using', 'let']);

// Whether the word await can go without joining or splitting statements.
function isRemovableAwait(tokens, index) {
  const token = tokens[index];
  const previous = tokens[index - 1];
  const following = tokens[index + 1];
  if (isProperty(previous) || previous?.value === 'for') return false;
  // A member named await in a class, an object or a type.
  const kind = token.parent?.kind;
  if (kind === 'class') return false;
  if (
    ['object', 'unknown'].includes(kind) &&
    (token.newline || previous.type === 'word' || ['{', ',', ';', '*'].includes(previous.value))
  )
    return false;
  if (!following || following.newline) return false;
  if (following.value === '(') return previous !== undefined && !token.newline;
  return following.type === 'word' && !NOT_AFTER_AWAIT.has(following.value);
}

const LEAVES = new Set(['return', 'throw']);

// The condition of if (...) return, if (...) throw and the same in a block.
function guardCondition(tokens, index) {
  const token = tokens[index];
  const opener = tokens[index + 1];
  if (
    isProperty(tokens[index - 1]) ||
    (token.parent !== undefined && token.parent.kind !== 'block') ||
    opener?.value !== '('
  )
    return undefined;
  const body = tokens[opener.close + 1];
  const first = body?.value === '{' ? tokens[opener.close + 2] : body;
  if (first?.type !== 'word' || !LEAVES.has(first.value)) return undefined;
  if (opener.close === index + 2) return undefined;
  if (opener.close === index + 3 && tokens[index + 2].value === 'false')
    return undefined;
  return { start: opener.end, end: tokens[opener.close].start };
}

function readTokens(source, path) {
  const typescript = /\.(?:[cm]?ts|tsx)$/.test(path);
  try {
    return tokenize(source, { jsx: !/\.[cm]?ts$/.test(path), typescript });
  } catch (error) {
    if (error instanceof Unreadable || error instanceof RangeError) return undefined;
    throw error;
  }
}

// Every place for a bug in the changed lines (a set of line numbers, or null
// for all of them): [{ path, kind, line, start, end, replacement }] in the
// order of the file; undefined when the file cannot be read with certainty.
export function findMutations(source, path, changedLines = null) {
  const typescript = /\.(?:[cm]?ts|tsx)$/.test(path);
  const tokens = readTokens(source, path);
  if (tokens === undefined) return undefined;
  markTypes(tokens);
  if (typescript) markAngles(tokens);
  const lineStarts = [0];
  for (let index = source.indexOf('\n'); index >= 0; index = source.indexOf('\n', index + 1))
    lineStarts.push(index + 1);
  let line = 1;
  const lineOf = (offset) => {
    while (line > 1 && lineStarts[line - 1] > offset) line -= 1;
    while (line < lineStarts.length && lineStarts[line] <= offset) line += 1;
    return line;
  };
  const sites = [];
  const add = (kind, from, start, end, replacement) => {
    const first = lineOf(from);
    const last = lineOf(end);
    if (changedLines !== null)
      for (let current = first; current <= last; current += 1)
        if (!changedLines.has(current)) return;
    sites.push({ path, kind, line: first, start, end, replacement });
  };
  for (const [index, token] of tokens.entries()) {
    if (token.inType) continue;
    if (token.type === 'word' && token.value === 'await') {
      if (isRemovableAwait(tokens, index)) {
        const space = /^\s*/.exec(source.slice(token.end, tokens[index + 1].start))[0];
        add('await', token.start, token.start, token.end + space.length, '');
      }
      continue;
    }
    if (token.type === 'word' && token.value === 'if') {
      const condition = guardCondition(tokens, index);
      if (condition) add('guard', token.start, condition.start, condition.end, 'false');
      continue;
    }
    const swap = SWAPS.get(token.value);
    if (!swap || !['word', 'punctuation'].includes(token.type)) continue;
    const [kind, replacement] = swap;
    if (kind === 'boolean' && !isBooleanValue(tokens, index)) continue;
    if (kind === 'boundary' && !isComparison(source, tokens, index)) continue;
    add(kind, token.start, token.start, token.end, replacement);
  }
  return sites;
}

export function applyMutation(source, { start, end, replacement }) {
  return source.slice(0, start) + replacement + source.slice(end);
}

// Comments and spaces, each comment with its end.
const WHOLE_TRIVIA = /^(?:\s|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029]|\/\*(?:[^*]|\*(?!\/))*\*\/)*$/u;
// A comment that applies to the line below it.
const DIRECTIVE = /-next-line|@ts-|\bignore\b/;

// Where a comment can go on a line of its own above the line of a bug: the
// offset of the start of that line. undefined when it is not certain that this
// is ordinary code: in a template or a string, between the tags of a JSX
// element, in a comment, or below a comment that applies to the next line.
export function commentPlace(source, { path, start: bugStart, line }) {
  const tokens = readTokens(source, path);
  if (tokens === undefined) return undefined;
  let place = 0;
  for (let count = 1; count < line; count += 1) place = source.indexOf('\n', place) + 1;
  if (place > bugStart || (place === 0 && source.startsWith('\ufeff'))) return undefined;
  let end = /^(?:#![^\r\n]*)?/.exec(source)[0].length;
  let elements = 0;
  for (const token of tokens) {
    if (token.start >= place) break;
    if (token.type === 'jsx') elements += token.value === '<' ? 1 : -1;
    end = token.end;
  }
  if (end > place || elements > 0) return undefined;
  const between = source.slice(end, place);
  return WHOLE_TRIVIA.test(between) && !DIRECTIVE.test(between) ? place : undefined;
}

// The source with the comment at each of the places, indented like the line
// below it. A place that is given twice gets one comment.
export function addComments(source, places, comment) {
  let result = source;
  for (const place of [...new Set(places)].sort((one, other) => other - one)) {
    const [, indent] = /^([ \t]*)/.exec(source.slice(place));
    const newline = /\r?\n/.exec(source.slice(place))?.[0] ?? /\r?\n/.exec(source)?.[0] ?? '\n';
    result = `${result.slice(0, place)}${indent}${comment}${newline}${result.slice(place)}`;
  }
  return result;
}

// The lines of the bug before and after it, each as one line of text.
export function mutationLines(source, site) {
  const from = source.lastIndexOf('\n', site.start - 1) + 1;
  const newline = source.indexOf('\n', site.end);
  const to = newline < 0 ? source.length : newline;
  const text = (value) => value.replace(/\s+/g, ' ').trim();
  return {
    before: text(source.slice(from, to)),
    after: text(
      source.slice(from, site.start) + site.replacement + source.slice(site.end, to),
    ),
  };
}

// At most max of the places, spread over files and kinds: each step takes a
// place of the least used pair of file and kind, then of the least used file
// and kind. Among equals a hash of the place decides, so the choice is not
// the first lines of a file and is the same every time.
export function selectMutations(sites, max) {
  const order = (site) =>
    createHash('sha256')
      .update(`${site.path}\0${site.kind}\0${site.start}`)
      .digest('hex');
  const left = sites
    .map((site) => ({ site, order: order(site), pair: `${site.kind}\0${site.path}` }))
    .sort((one, other) => (one.order < other.order ? -1 : 1));
  const used = new Map();
  const count = (key) => used.get(key) ?? 0;
  const chosen = [];
  while (chosen.length < max && left.length > 0) {
    let best = 0;
    let bestCost;
    for (const [index, { site, pair }] of left.entries()) {
      const cost = [count(pair), count(site.path) + count(site.kind)];
      if (
        bestCost === undefined ||
        cost[0] < bestCost[0] ||
        (cost[0] === bestCost[0] && cost[1] < bestCost[1])
      ) {
        best = index;
        bestCost = cost;
      }
    }
    const [{ site, pair }] = left.splice(best, 1);
    for (const key of [pair, site.path, site.kind]) used.set(key, count(key) + 1);
    chosen.push(site);
  }
  return chosen.sort((one, other) =>
    one.path === other.path
      ? one.start - other.start
      : one.path < other.path
        ? -1
        : 1,
  );
}
