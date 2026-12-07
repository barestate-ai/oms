import { DIAGNOSIS_LIMIT, diagnose, lookupProgramReference, omsCommand, readLocalIdls } from '@oms/engine';
import { programForPeople } from './tui/solana-commands.ts';
import { displayText } from './tui/transcript.ts';

interface Output {
  log: (line: string) => void;
  error: (line: string) => void;
}

export async function runDiagnoseCommand(
  args: string[],
  folder: string,
  readStdin: () => Promise<string>,
  { log, error }: Output,
): Promise<number> {
  if (args.length !== 1 || args[0] !== '-') {
    error(`Usage: ${omsCommand()} diagnose -`);
    return 2;
  }
  const diagnosis = await diagnose(await readStdin(), { idls: () => readLocalIdls(folder) });
  if (diagnosis) {
    const cleaned = displayText(diagnosis, DIAGNOSIS_LIMIT);
    const bounded = Buffer.from(cleaned)
      .subarray(0, DIAGNOSIS_LIMIT - 1)
      .toString('utf8')
      .replace(/\uFFFD$/, '');
    if (bounded) log(bounded);
  }
  return 0;
}

export function runProgramCommand(args: string[], { log, error }: Output): number {
  const [name, instruction] = args;
  if (!name || args.length > 2) {
    error(`Usage: ${omsCommand()} program <name> [instruction]`);
    return 2;
  }
  log(displayText(programForPeople(lookupProgramReference(name, instruction), name), Infinity));
  return 0;
}
