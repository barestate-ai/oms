import { stripVTControlCharacters } from 'node:util';
import { Input } from '@earendil-works/pi-tui';

const PASTE = /^\x1b\[200~([\s\S]*)\x1b\[201~$/;

/** Pasted text for a one-line field: terminal codes go, and line breaks, tabs and other control characters become spaces. */
export function oneLine(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .trim();
}

/** A bracketed paste cleaned with `oneLine`; any other input as it is. */
export function cleanPaste(data: string): string {
  const paste = PASTE.exec(data);
  return paste ? `\x1b[200~${oneLine(paste[1]!)}\x1b[201~` : data;
}

/**
 * A bracketed paste for a one-row search or replace field: line breaks become spaces and terminal codes go, but tabs
 * and spaces at the ends stay, since they may be what is searched for or written.
 */
export function pasteOnOneRow(data: string): string {
  const paste = PASTE.exec(data);
  return paste ? `\x1b[200~${stripVTControlCharacters(paste[1]!).replace(/\r\n|\r|\n/g, ' ')}\x1b[201~` : data;
}

/**
 * pi's one-line field with pastes cleaned. pi's own field keeps escape codes from the clipboard, which would then be
 * written to the terminal on every frame, and runs pasted lines together without a space.
 */
export class LineInput extends Input {
  override handleInput(data: string): void {
    super.handleInput(cleanPaste(data));
  }
}
