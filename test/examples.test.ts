import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { generateConfig } from '../src/server/workflow.js';

const dir = 'examples/workflows';

describe('example workflows', () => {
  it.each(readdirSync(dir))('%s is valid and documents every value it needs', (name) => {
    const content = readFileSync(`${dir}/${name}`, 'utf8');
    const { workflows: [workflow], requirements } = generateConfig([{ path: name, content }]);
    expect(workflow.error).toBeUndefined();
    const comments = content.split('\n').filter((line) => line.startsWith('#')).join('\n');
    for (const { key } of requirements) expect(comments).toContain(key);
  });
});
