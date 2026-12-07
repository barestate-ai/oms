import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { hideKnowledgeBlocks } from '@oms/engine';
import { maskSecrets } from '../tui/secret-mask.ts';

/** Terminal sequences, hidden knowledge blocks and anything secret-shaped never reach the output; tabs stay. */
export const cleanOutput = (text: string): string =>
  maskSecrets(
    stripTerminalSequences(hideKnowledgeBlocks(text))
      .replace(/\r\n?/g, '\n')
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f‪-‮⁦-⁩]/g, ''),
  );
