// src/shared/TermsMarkdown.tsx
//
// Renders the subset of Markdown the terms documents use: headings
// (#, ##, ###), bold, italic, paragraphs, bullet lists, numbered lists.
// No raw HTML is ever rendered — the content comes from the DB (edited by
// the admin), so it must be treated as untrusted text.

import type { ReactNode } from 'react';

type Block =
  | { type: 'h1'; text: string }
  | { type: 'h2'; text: string }
  | { type: 'h3'; text: string }
  | { type: 'p'; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'hr' };

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    if (m[1] !== undefined) {
      nodes.push(<strong key={k++} className="text-gray-900 dark:text-white">{m[1]}</strong>);
    } else if (m[2] !== undefined) {
      nodes.push(<em key={k++}>{m[2]}</em>);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function parseBlocks(content: string): Block[] {
  const lines = content.split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  let ul: string[] | null = null;
  let ol: string[] | null = null;
  const flush = () => {
    if (para.length) {
      blocks.push({ type: 'p', text: para.join(' ') });
      para = [];
    }
    if (ul) {
      blocks.push({ type: 'ul', items: ul });
      ul = null;
    }
    if (ol) {
      blocks.push({ type: 'ol', items: ol });
      ol = null;
    }
  };
  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      flush();
      continue;
    }
    if (t === '---' || t === '***') {
      flush();
      blocks.push({ type: 'hr' });
      continue;
    }
    const h = t.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      flush();
      blocks.push({
        type: h[1].length === 1 ? 'h1' : h[1].length === 2 ? 'h2' : 'h3',
        text: h[2],
      });
      continue;
    }
    if (t.startsWith('- ')) {
      if (ol) flush();
      if (!ul) {
        flush();
        ul = [];
      }
      ul.push(t.slice(2).trim());
      continue;
    }
    const num = t.match(/^\d+\.\s+(.*)$/);
    if (num) {
      if (ul) flush();
      if (!ol) {
        flush();
        ol = [];
      }
      ol.push(num[1].trim());
      continue;
    }
    if (ul || ol) flush();
    para.push(t);
  }
  flush();
  return blocks;
}

export function TermsMarkdown({ content }: { content: string }) {
  const blocks = parseBlocks(content);
  return (
    <div>
      {blocks.map((b, i) => {
        switch (b.type) {
          case 'h1':
            return (
              <h2 key={i} className="text-2xl font-black text-gray-900 dark:text-white mb-2 leading-tight">
                {renderInline(b.text)}
              </h2>
            );
          case 'h2':
            return (
              <h3 key={i} className="text-[12px] font-black text-gray-500 dark:text-gray-400 uppercase tracking-widest px-2 mb-4 mt-10">
                {renderInline(b.text)}
              </h3>
            );
          case 'h3':
            return (
              <h4 key={i} className="text-[13px] font-black text-gray-700 dark:text-gray-200 uppercase tracking-widest px-2 mb-3 mt-8">
                {renderInline(b.text)}
              </h4>
            );
          case 'p':
            return (
              <p key={i} className="px-2 mb-4 text-[14px] text-gray-600 dark:text-gray-300 leading-relaxed">
                {renderInline(b.text)}
              </p>
            );
          case 'ul':
            return (
              <ul key={i} className="px-2 mb-4 space-y-2 list-disc list-inside text-[14px] text-gray-600 dark:text-gray-300 leading-relaxed">
                {b.items.map((item, j) => (
                  <li key={j}>{renderInline(item)}</li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={i} className="px-2 mb-4 space-y-2 list-decimal list-inside text-[14px] text-gray-600 dark:text-gray-300 leading-relaxed">
                {b.items.map((item, j) => (
                  <li key={j}>{renderInline(item)}</li>
                ))}
              </ol>
            );
          case 'hr':
            return <hr key={i} className="my-8 border-gray-200 dark:border-gray-800" />;
        }
      })}
    </div>
  );
}
