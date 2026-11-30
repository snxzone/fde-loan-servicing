export type Comparison = {
  kind: "comparison";
  title: string;
  unit: "paise" | "payments";
  view: "table" | "chart";
  points: [{ label: string; value: number }, { label: string; value: number }];
  summary?: string;
};

export type LedgerPayment = {
  id: string;
  posted: string;
  amount: number;
  status: string;
};
export type Interaction = { id: string; happened: string; channel: string; summary: string };

export type AnswerVisual =
  | Comparison
  | { kind: "interactions"; summary: string; rows: Interaction[] }
  | { kind: "payments"; summary: string; rows: LedgerPayment[] };

export type AnswerPart = {
  title: string;
  text: string;
  sources: string[];
  visual?: AnswerVisual;
};

export type Result = AnswerPart & {
  action?: string;
  actionKind?: "escalation";
  filedAction?: string;
  reviewCleared?: boolean;
  receipt?: string;
  readback?: string;
  speech?: string;
  amount?: number;
  conversational?: boolean;
  parts?: AnswerPart[];
  facts?: { label: string; value: string }[];
};
