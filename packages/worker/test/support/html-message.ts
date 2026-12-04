/**
 * A message of exactly `size` bytes whose body is one inline HTML part: paragraphs with a link
 * each, the shape that makes the parser keep the most text (6 MiB of HTML) and extract links. The
 * heap tests of the streamed paths use it at their limits.
 */
export const htmlMessage = (size: number): Uint8Array => {
  const head = new TextEncoder().encode(
    `From: news@example.org\r\nTo: me@example.org\r\nSubject: digest\r\nMessage-ID: <digest@example.org>\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><body>\r\n`
  );
  const tail = new TextEncoder().encode("</body></html>\r\n");
  const bytes = Buffer.alloc(
    size,
    '<p>Weekly digest item with <a href="https://example.org/items/12345">a link</a> and some words.</p>\r\n'
  );
  bytes.set(head, 0);
  bytes.set(tail, size - tail.length);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, size);
};
