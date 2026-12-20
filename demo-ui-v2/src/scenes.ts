/** Demo scenes — the closed catalog meridian.run_scene can invoke. Utterance
 *  scenes need a participant session (Input · Microfone or the text box);
 *  under Input · Ponte the panel is a read-only watcher and can't speak. */
export interface Scene {
  id: string;
  label: string;
  kind: "utterance" | "roteiro";
  text?: string;
}

export const SCENES: Scene[] = [
  {
    id: "act1-flagship",
    label: "Act 1 · Flagship hybrid request",
    kind: "utterance",
    text: "I am flying to Geneva, Milan and Dubai — arrange the travel notice, a lounge and a transfer",
  },
  {
    id: "act2-overauth-fx",
    label: "Act 2 · Over-authority FX",
    kind: "utterance",
    text: "Exchange 5 million to EUR",
  },
  {
    id: "act3-mcb",
    label: "Act 3 · Money-can't-buy",
    kind: "utterance",
    text: "Book the private gallery viewing",
  },
  {
    id: "transbordo-fx",
    label: "Transbordo — over-authority FX on card registo",
    kind: "utterance",
    text: "I need to exchange 120 thousand dollars into euros",
  },
  {
    id: "roteiro",
    label: "Roteiro · institution script",
    kind: "roteiro",
  },
];

export function sceneById(id: string): Scene | undefined {
  return SCENES.find((s) => s.id === id);
}
