/**
 * Gora's ProseMirror documents: readable text from a stored description or comment, and a doc
 * from the Markdown a person confirmed (src/gora-doc.js).
 */
const assert = require('assert');
const { docToText, markdownToDoc, markdownToDocString } = require('../src/gora-doc');

const text = (t, marks) => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
const para = (...content) => ({ type: 'paragraph', content });
const item = (...content) => ({ type: 'list_item', content });

const tests = {
  'null, undefined, empty and non-text values read as empty'() {
    assert.strictEqual(docToText(null), '');
    assert.strictEqual(docToText(undefined), '');
    assert.strictEqual(docToText(''), '');
    assert.strictEqual(docToText(42), '');
  },
  'a plain description passes through as text'() {
    assert.strictEqual(docToText('  หน้า login ค้าง\nกด submit สองครั้ง  '), 'หน้า login ค้าง\nกด submit สองครั้ง');
    assert.strictEqual(docToText('{ ไม่ใช่ JSON'), '{ ไม่ใช่ JSON', 'text that only starts with a brace');
    assert.strictEqual(docToText('{"type":"note","text":"x"}'), '{"type":"note","text":"x"}', 'JSON that is not a doc');
  },
  'every node and mark Gora uses, as a JSON string'() {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [text('สาเหตุ')] },
        para(
          text('ดู '),
          text('ไฟล์', [{ type: 'strong' }]),
          text(' '),
          text('ด่วน', [{ type: 'em' }]),
          text(' '),
          text('auth.js', [{ type: 'code' }]),
          { type: 'hard_break' },
          text('PR', [{ type: 'link', attrs: { href: 'https://git.example/pr/1' } }])
        ),
        {
          type: 'bullet_list',
          content: [
            item(para(text('หนึ่ง')), { type: 'bullet_list', content: [item(para(text('ย่อย')))] }),
            item(para(text('สอง'))),
          ],
        },
        { type: 'ordered_list', attrs: { order: 3 }, content: [item(para(text('สาม'))), item(para(text('สี่')))] },
        { type: 'code_block', attrs: { language: 'js' }, content: [text('const a = 1;\nconst b = 2;')] },
        {
          type: 'table',
          content: [
            { type: 'table_row', content: [{ type: 'table_header', content: [para(text('ช่อง'))] }, { type: 'table_header', content: [para(text('ค่า'))] }] },
            { type: 'table_row', content: [{ type: 'table_cell', content: [para(text('a'))] }, { type: 'table_cell', content: [para(text('1'))] }] },
          ],
        },
        para(text('ภาพ: '), { type: 'image', attrs: { src: 'https://img.example/a.png' } }),
      ],
    };
    assert.strictEqual(
      docToText(JSON.stringify(doc)),
      [
        '## สาเหตุ',
        'ดู **ไฟล์** _ด่วน_ `auth.js`\n[PR](https://git.example/pr/1)',
        '- หนึ่ง\n  - ย่อย\n- สอง',
        '3. สาม\n4. สี่',
        '```js\nconst a = 1;\nconst b = 2;\n```',
        '| ช่อง | ค่า |\n| a | 1 |',
        'ภาพ: [image]',
      ].join('\n\n')
    );
  },
  'a doc object reads the same as its JSON string; empty paragraphs are dropped'() {
    const doc = { type: 'doc', content: [para(text('a')), { type: 'paragraph' }, para(text('b'))] };
    assert.strictEqual(docToText(doc), 'a\n\nb');
    assert.strictEqual(docToText(JSON.stringify(doc)), 'a\n\nb');
    assert.strictEqual(docToText('{"type":"doc"}'), '', 'a doc with no content');
  },
  'a link whose text is its address reads as the address'() {
    const doc = { type: 'doc', content: [para(text('https://a.example/x', [{ type: 'link', attrs: { href: 'https://a.example/x' } }]))] };
    assert.strictEqual(docToText(doc), 'https://a.example/x');
  },

  'Markdown: headings and paragraphs, a line break inside a paragraph kept'() {
    assert.deepStrictEqual(markdownToDoc('## สรุปสำหรับการ์ด\n\nบรรทัดแรก\nบรรทัดสอง\n\n# ใหญ่'), {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [text('สรุปสำหรับการ์ด')] },
        para(text('บรรทัดแรก'), { type: 'hard_break' }, text('บรรทัดสอง')),
        { type: 'heading', attrs: { level: 1 }, content: [text('ใหญ่')] },
      ],
    });
  },
  'Markdown: bold, inline code, links and bare addresses'() {
    assert.deepStrictEqual(markdownToDoc('แก้ **`auth.js` บรรทัด 40** ดู [PR #12](https://git.example/pr/12) หรือ https://ci.example/run/9.'), {
      type: 'doc',
      content: [
        para(
          text('แก้ '),
          text('auth.js', [{ type: 'strong' }, { type: 'code' }]),
          text(' บรรทัด 40', [{ type: 'strong' }]),
          text(' ดู '),
          text('PR #12', [{ type: 'link', attrs: { href: 'https://git.example/pr/12' } }]),
          text(' หรือ '),
          text('https://ci.example/run/9', [{ type: 'link', attrs: { href: 'https://ci.example/run/9' } }]),
          text('.')
        ),
      ],
    });
  },
  'Markdown: what is not bold or a link stays text'() {
    assert.deepStrictEqual(markdownToDoc('__init__ กับ **ไม่ปิด และ [x](javascript:alert(1))'), {
      type: 'doc',
      content: [para(text('__init__ กับ **ไม่ปิด และ [x](javascript:alert(1))'))],
    });
  },
  'Markdown: bullet lists (nested, loose) and numbered lists with their start'() {
    assert.deepStrictEqual(markdownToDoc('- หนึ่ง\n  - ย่อย\n- สอง\n\n- สาม\n\n3. ก\n4) ข'), {
      type: 'doc',
      content: [
        {
          type: 'bullet_list',
          content: [
            item(para(text('หนึ่ง')), { type: 'bullet_list', content: [item(para(text('ย่อย')))] }),
            item(para(text('สอง'))),
            item(para(text('สาม'))),
          ],
        },
        { type: 'ordered_list', attrs: { order: 3 }, content: [item(para(text('ก'))), item(para(text('ข')))] },
      ],
    });
    const one = markdownToDoc('1. a\n2. b');
    assert.strictEqual(one.content[0].attrs, undefined, 'a list from 1 needs no start');
  },
  'Markdown: fenced code keeps its text and language, untouched by inline rules'() {
    assert.deepStrictEqual(markdownToDoc('ก่อน\n```js\nconst a = **1**;\n\n`x`\n```\nหลัง\n```\n```'), {
      type: 'doc',
      content: [
        para(text('ก่อน')),
        { type: 'code_block', attrs: { language: 'js' }, content: [text('const a = **1**;\n\n`x`')] },
        para(text('หลัง')),
        { type: 'code_block' },
      ],
    });
  },
  'Markdown: empty text is a doc with one empty paragraph; CRLF reads like LF'() {
    assert.deepStrictEqual(markdownToDoc(''), { type: 'doc', content: [{ type: 'paragraph' }] });
    assert.deepStrictEqual(markdownToDoc('a\r\nb'), markdownToDoc('a\nb'));
  },
  'the comment body is the doc as a JSON string, and reads back as the same text'() {
    const md = '## สรุปสำหรับการ์ด\n\nสาเหตุคือ **cache** ใน `auth.js`\n\n- ล้าง cache\n- เพิ่มเทส\n\n```sh\nnpm test\n```\n\n— สรุปโดย Claude ผ่าน Agent Mission Control';
    const body = markdownToDocString(md);
    assert.strictEqual(typeof body, 'string');
    assert.strictEqual(JSON.parse(body).type, 'doc');
    assert.strictEqual(docToText(body), md);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL ${name}\n${err.stack}`);
  }
}
if (failed) {
  console.error(`❌ Gora doc checks failed: ${failed}`);
  process.exitCode = 1;
} else {
  console.log('✅ Gora doc checks passed!');
}
