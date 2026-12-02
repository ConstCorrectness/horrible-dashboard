/**
 * "Ask about this": hand a question to the interpretability agent's Ask strip.
 *
 * Kept apart from `AskPanel.tsx` on purpose. Every section's header carries the
 * button, and importing the panel here would put `ChatWidget` — and the 3D avatar
 * it imports — into every section's chunk. This file imports nothing heavy; the
 * panel loads only when the strip opens.
 */
import { getInterpDockAskHandler } from '../../interp-dock';
import { revealRegionView } from '../../layout/controller';
import { getModelLocus } from '../../model-locus';
import { sendInChat } from '../agent/openSession';
import { locusLabel } from './locus-label';

export const INTERP_AGENT = 'interp';
export const ASK_VIEW = 'interp.ask';

/**
 * Ask the interpretability agent (or the standalone Orchestrator side panel)
 * about `subject`.
 */
export function askInterp(subject: string): void {
  const where = locusLabel(getModelLocus());
  const prompt =
    `Explain what I'm looking at in the ${subject}` +
    (where ? `, at ${where}` : '') +
    '. Ground it in interp.state.';
  const dockHandler = getInterpDockAskHandler();
  if (dockHandler) {
    dockHandler(prompt, subject);
    return;
  }
  revealRegionView(ASK_VIEW);
  sendInChat(prompt, { agentId: INTERP_AGENT, open: false });
}
