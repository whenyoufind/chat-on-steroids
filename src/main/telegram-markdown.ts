import { Lexer, type Token, type Tokens } from 'marked';

type Entity = { type: 'bold' | 'italic' | 'strikethrough' | 'code' | 'pre'; offset: number; length: number; language?: string };
export type TelegramPart = { text: string; entities?: Entity[] };

/** Conservative subset: only explicit Telegram entities, never parse_mode or HTML.
 * Unsupported Markdown remains readable as source (including links and tables). */
export function telegramMarkdown(source: string): TelegramPart {
  try {
    let text = '';
    const entities: Entity[] = [];
    const append = (value: string, type?: Entity['type'], language?: string) => {
      if (type && value.trim()) entities.push({ type, offset: text.length, length: value.length, ...(language ? { language } : {}) });
      text += value;
    };
    const inline = (tokens: Token[]) => {
      for (const token of tokens) {
        if (token.type === 'codespan') append((token as Tokens.Codespan).text, 'code');
        else if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
          const styled = token as Tokens.Strong | Tokens.Em | Tokens.Del;
          // Avoid invalid nesting (particularly code inside formatting) or hiding link targets.
          if (styled.tokens.every(child => child.type === 'text')) {
            append(styled.text, token.type === 'strong' ? 'bold' : token.type === 'em' ? 'italic' : 'strikethrough');
          } else append(token.raw);
        } else append(token.raw);
      }
    };
    const tokens = new Lexer({ gfm: true }).lex(source);
    if (tokens.map(token => token.raw).join('') !== source) return { text: source };
    for (const token of tokens) {
      if (token.type === 'paragraph') {
        inline((token as Tokens.Paragraph).tokens);
        const suffix = token.raw.match(/\n+$/)?.[0];
        if (suffix && !text.endsWith(suffix)) append(suffix);
      } else if (token.type === 'heading') {
        const heading = token as Tokens.Heading;
        append(heading.text, 'bold');
        append(heading.raw.match(/\n+$/)?.[0] ?? '');
      } else if (token.type === 'code') {
        const code = token as Tokens.Code;
        const language = code.lang && /^[a-zA-Z0-9_+#.-]{1,32}$/.test(code.lang) ? code.lang : undefined;
        append(code.text, 'pre', language);
        append(code.raw.match(/\n+$/)?.[0] ?? '');
      } else append(token.raw);
    }
    // Preserve plain text byte-for-byte, and never lose an unhandled token.
    if (!entities.length || !text.trim()) return { text: source };
    return { text, entities };
  } catch { return { text: source }; }
}

/** Telegram uses UTF-16 offsets. Clip each formatting span to its own outgoing message.
 * Every part is valid on its own, including long code blocks spanning several messages. */
export function splitTelegramPart(part: TelegramPart, max = 3900): TelegramPart[] {
  const result: TelegramPart[] = [];
  let start = 0;
  while (start < part.text.length) {
    let end = Math.min(start + max, part.text.length);
    if (end < part.text.length && /[\uD800-\uDBFF]/u.test(part.text[end - 1]!) && /[\uDC00-\uDFFF]/u.test(part.text[end]!)) end--;
    const text = part.text.slice(start, end);
    const entities = part.entities?.flatMap(entity => {
      const first = Math.max(start, entity.offset), last = Math.min(end, entity.offset + entity.length);
      return first < last && part.text.slice(first, last).trim()
        ? [{ ...entity, offset: first - start, length: last - first }] : [];
    });
    result.push({ text, ...(entities?.length && entities.length <= 100 ? { entities } : {}) });
    start = end;
  }
  return result;
}
