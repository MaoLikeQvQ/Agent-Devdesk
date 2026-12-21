export type Finding = {
  /** UTF-16 offsets into the unchanged input. Never store the matched value in a finding. */
  start: number;
  end: number;
  kind: string;
  action: "block" | "drop" | "mask";
  detector: string;
};

export type TextInput = {
  text: string;
  source: string;
  localOnlyTerms?: readonly string[];
  manualMasks?: readonly string[];
};
