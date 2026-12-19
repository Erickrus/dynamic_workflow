import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, basename, extname } from "node:path";

/**
 * File tools available to worker agents. In the Managed Agents sandbox these
 * are the platform's `read`/`write`/`edit`/`glob`/`grep` tools (no shell, no
 * web). Here they are plain functions over a root directory, restricted so a
 * caller cannot escape it.
 */

export function ensureInside(root: string, p: string): string {
  const abs = resolve(root, p);
  if (abs !== root && !abs.startsWith(root + "/")) {
    throw new Error(`path escapes root: ${p}`);
  }
  return abs;
}

export function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push(relative(root, full));
    }
  };
  visit(root);
  return out.sort();
}

/** Minimal glob: `*` matches within a segment, `**` crosses directories. */
export function glob(root: string, pattern: string): string[] {
  const rx = globToRegExp(pattern);
  return walk(root).filter((rel) => rx.test(rel));
}

export function globToRegExp(pattern: string): RegExp {
  let i = 0;
  let src = "^";
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          src += "(?:.*/)?";
          i += 3;
        } else {
          src += ".*";
          i += 2;
        }
      } else {
        src += "[^/]*";
        i++;
      }
    } else if ("\\^$.|?+()[]{}".includes(c)) {
      src += "\\" + c;
      i++;
    } else {
      src += c;
      i++;
    }
  }
  src += "$";
  return new RegExp(src);
}

export interface GrepMatch {
  file: string;
  line: number;
  text: string;
}

export function grep(root: string, pattern: RegExp | string): GrepMatch[] {
  const rx = pattern instanceof RegExp ? pattern : new RegExp(pattern);
  const matches: GrepMatch[] = [];
  for (const rel of walk(root)) {
    const text = readFileSync(join(root, rel), "utf8");
    text.split("\n").forEach((line, idx) => {
      if (rx.test(line)) matches.push({ file: rel, line: idx + 1, text: line });
    });
  }
  return matches;
}

export function readFileSafe(root: string, rel: string): string {
  return readFileSync(ensureInside(root, rel), "utf8");
}

export function baseName(rel: string): string {
  return basename(rel);
}

export function stem(rel: string): string {
  return basename(rel, extname(rel));
}

export function fileSize(root: string, rel: string): number {
  return statSync(ensureInside(root, rel)).size;
}
