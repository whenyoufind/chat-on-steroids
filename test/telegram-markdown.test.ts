import { describe, expect, it } from 'vitest';
import { splitTelegramPart, telegramMarkdown } from '../src/main/telegram-markdown.js';

describe('Telegram safe formatting', () => {
  it('uses UTF-16 offsets and explicit entities for supported Markdown', () => {
    const part = telegramMarkdown('😀 **bold** and *italic* with `code`.');
    expect(part).toEqual({ text: '😀 bold and italic with code.', entities: [
      { type: 'bold', offset: 3, length: 4 },
      { type: 'italic', offset: 12, length: 6 },
      { type: 'code', offset: 24, length: 4 }
    ] });
  });
  it('splits a long code block without separating surrogate pairs or losing text', () => {
    const code = 'x'.repeat(3899) + '😀' + 'y'.repeat(5000);
    const parts = splitTelegramPart(telegramMarkdown('```ts\n' + code + '\n```'));
    expect(parts.map(part => part.text).join('')).toBe(code);
    for (const part of parts) {
      expect(part.text.length).toBeLessThanOrEqual(3900);
      expect(part.text).not.toMatch(/[\uD800-\uDBFF]$/u);
      expect(part.entities).toEqual([{ type: 'pre', offset: 0, length: part.text.length, language: 'ts' }]);
    }
  });
  it('keeps unsupported formatting as literal source, without making hidden links or HTML entities', () => {
    const raw = '[click](https://example.com) <script>abc</script>';
    expect(telegramMarkdown(raw)).toEqual({ text: raw });
    expect(telegramMarkdown('**bold** ' + raw).text).toBe('bold ' + raw);
  });
  it('never drops a reference definition in a partially supported message', () => {
    const raw = '**bold** [link][id]\n\n[id]: https://example.com';
    expect(telegramMarkdown(raw).text).toContain('https://example.com');
  });
});
