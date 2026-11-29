import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Finds the `new WeakMap` / `new WeakSet` of the body's source, for the test that keeps a memory keyed by the motor port from coming back
 * (tests/unit/minecraftBodyKeyGuard.test.ts). Only erasable TypeScript here, so that a plain `node` can run it too.
 *
 * Comments, strings, templates and regular expressions are blanked first, so a word in a comment or a string is not a declaration, and the
 * type arguments (`new WeakMap<object, X>()`, over several lines or not) do not hide one.
 */
export interface WeakDeclaration { file: string; line: number; name: string; kind: 'WeakMap' | 'WeakSet' }

/** The source with the inside of comments, strings, templates and regular expressions turned into spaces (newlines are kept, so the lines still count). */
export function blankNonCode(source: string): string {
  const out = source.split('');
  const blank = (from: number, to: number) => { for (let k = from; k < to && k < out.length; k++) if (source[k] !== '\n') out[k] = ' '; };
  const braces: number[] = [];   // for each open `${` of a template: the depth of `{` it sits in
  let depth = 0, i = 0, lastCode = '';
  const regexAllowed = () => lastCode === '' || '(,=:[!&|?{};+-*%<>~^'.includes(lastCode);
  while (i < source.length) {
    const c = source[i], next = source[i + 1];
    if (c === '/' && next === '/') { const end = source.indexOf('\n', i); const to = end < 0 ? source.length : end; blank(i, to); i = to; continue; }
    if (c === '/' && next === '*') { const end = source.indexOf('*/', i + 2); const to = end < 0 ? source.length : end + 2; blank(i, to); i = to; continue; }
    if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < source.length && source[k] !== c && source[k] !== '\n') k += source[k] === '\\' ? 2 : 1;
      blank(i + 1, k); i = k + 1; lastCode = c; continue;
    }
    if (c === '`') {
      let k = i + 1;
      while (k < source.length && source[k] !== '`') {
        if (source[k] === '\\') { k += 2; continue; }
        if (source[k] === '$' && source[k + 1] === '{') { blank(i + 1, k); braces.push(depth); depth++; i = k + 2; lastCode = '{'; k = -1; break; }
        k++;
      }
      if (k === -1) continue;
      blank(i + 1, k); i = k + 1; lastCode = '`'; continue;
    }
    if (c === '}' && braces.length && braces[braces.length - 1] === depth - 1) {
      // the end of a `${ ... }` inside a template: the template goes on
      braces.pop(); depth--;
      let k = i + 1;
      const start = k;
      while (k < source.length && source[k] !== '`') {
        if (source[k] === '\\') { k += 2; continue; }
        if (source[k] === '$' && source[k + 1] === '{') { blank(start, k); braces.push(depth); depth++; i = k + 2; lastCode = '{'; k = -1; break; }
        k++;
      }
      if (k === -1) continue;
      blank(start, k); i = k + 1; lastCode = '`'; continue;
    }
    if (c === '/' && regexAllowed()) {
      let k = i + 1, inClass = false;
      while (k < source.length && source[k] !== '\n' && (inClass || source[k] !== '/')) {
        if (source[k] === '\\') { k += 2; continue; }
        if (source[k] === '[') inClass = true; else if (source[k] === ']') inClass = false;
        k++;
      }
      if (source[k] === '/') { blank(i + 1, k); i = k + 1; lastCode = '/'; continue; }
    }
    if (c === '{') depth++; else if (c === '}') depth--;
    if (!/\s/u.test(c)) lastCode = c;
    i++;
  }
  return out.join('');
}

const DECLARATION = /new\s+Weak(Map|Set)\b/gu;

/** Every `new WeakMap` / `new WeakSet` in one file's source, with the name it is assigned to (`(unnamed)` when it is not assigned to one). */
export function weakDeclarationsOf(file: string, source: string): WeakDeclaration[] {
  const code = blankNonCode(source), found: WeakDeclaration[] = [];
  for (const match of code.matchAll(DECLARATION)) {
    const before = code.slice(Math.max(0, match.index! - 300), match.index);
    // `const name: Type = new ...` (the annotation may hold `=>` and `<>`), else `name = new ...` (a field, an assignment).
    const named = /(?:const|let|var|readonly|private|public|protected|static)\s+([A-Za-z_$][\w$]*)\s*:[^;]*=\s*$/u.exec(before) ?? /([A-Za-z_$][\w$]*)\s*=\s*$/u.exec(before);
    found.push({ file, line: code.slice(0, match.index).split('\n').length, name: named ? named[1] : '(unnamed)', kind: match[1] === 'Map' ? 'WeakMap' : 'WeakSet' });
  }
  return found;
}

/** The lines that plainly hold a declaration in the raw text (not a comment line, nothing quoted before it): a floor for what the scan above must find. */
export function plainDeclarationLines(source: string): number {
  let count = 0;
  for (const raw of source.split('\n')) {
    const at = raw.search(/new\s+Weak(Map|Set)\b/u);
    if (at < 0) continue;
    const trimmed = raw.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    if (/["'`]|\/\//u.test(raw.slice(0, at))) continue;
    count++;
  }
  return count;
}

/** All the source files (`.ts`) under `root`, as paths relative to it with `/`. */
export function sourceFilesUnder(root: string, dir = root): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFilesUnder(root, full));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) files.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return files.sort();
}

/** Every declaration under `root`, and the files where the scan found fewer than the plain lines show (it lost one). */
export function scanWeakDeclarations(root: string): { found: WeakDeclaration[]; lost: string[] } {
  const found: WeakDeclaration[] = [], lost: string[] = [];
  for (const file of sourceFilesUnder(root)) {
    const source = readFileSync(path.join(root, file), 'utf8');
    if (!/Weak(Map|Set)/u.test(source)) continue;
    const here = weakDeclarationsOf(file, source);
    if (here.length < plainDeclarationLines(source)) lost.push(file);
    found.push(...here);
  }
  return { found, lost };
}
