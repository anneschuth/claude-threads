/**
 * No file in src/ may import itself through other files. A cycle makes load
 * order matter, and it usually means that two modules are really one. Type
 * imports count too: they are how a cycle starts.
 */
import { describe, expect, it } from 'bun:test';
import { Glob } from 'bun';
import { existsSync, readFileSync } from 'fs';
import { dirname, join, relative } from 'path';
import ts from 'typescript';

const SRC = import.meta.dir;

/** The files each file imports, by path relative to src/. */
function importGraph(): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const file of [...new Glob('**/*.{ts,tsx}').scanSync(SRC)].sort()) {
    const { importedFiles } = ts.preProcessFile(readFileSync(join(SRC, file), 'utf-8'));
    const imports = importedFiles
      .filter(({ fileName }) => fileName.startsWith('.'))
      .map(({ fileName }) => join(SRC, dirname(file), fileName.replace(/\.js$/, '')))
      .flatMap((path) => [`${path}.ts`, `${path}.tsx`].filter((candidate) => existsSync(candidate)))
      .map((path) => relative(SRC, path));
    graph.set(file, imports);
  }
  return graph;
}

/** Every import that closes a cycle, as the chain of files it goes through. */
function findCycles(graph: Map<string, string[]>): string[] {
  const cycles: string[] = [];
  const done = new Set<string>();
  const chain: string[] = [];

  const visit = (file: string): void => {
    const start = chain.indexOf(file);
    if (start !== -1) {
      cycles.push([...chain.slice(start), file].join(' -> '));
      return;
    }
    if (done.has(file)) return;
    chain.push(file);
    for (const imported of graph.get(file) ?? []) visit(imported);
    chain.pop();
    done.add(file);
  };

  for (const file of graph.keys()) visit(file);
  return cycles;
}

describe('imports in src/', () => {
  const graph = importGraph();

  it('are found', () => {
    expect(graph.get('mcp/mcp-server.ts')).toContain('mcp/permission-prompt.ts');
  });

  it('have no cycles', () => {
    expect(findCycles(graph)).toEqual([]);
  });

  it('would be reported when they have one', () => {
    expect(findCycles(new Map([['a', ['b']], ['b', ['c']], ['c', ['b']]]))).toEqual(['b -> c -> b']);
  });
});
