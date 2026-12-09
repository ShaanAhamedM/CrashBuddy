/** How a step finds the thing on the page. `text` is what a person sees: a label, button or link. */
export type JourneyTarget =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'selector'; readonly selector: string };

/** What an `expect` step looks for after the previous steps. */
export type JourneyExpectation =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'noText'; readonly text: string }
  | { readonly kind: 'urlContains'; readonly text: string };

export type JourneyStep =
  | { readonly action: 'goto'; readonly path: string }
  | { readonly action: 'click'; readonly target: JourneyTarget }
  | { readonly action: 'fill'; readonly target: JourneyTarget; readonly value: string }
  | { readonly action: 'expect'; readonly expectation: JourneyExpectation }
  | { readonly action: 'wait'; readonly ms: number };

export interface Journey {
  readonly name: string;
  readonly steps: readonly JourneyStep[];
  /** How many visitors replay this journey at the same time in the load check (2 to 20). */
  readonly visitors?: number;
}

/**
 * Field values of one test account, as written in the file. A value that starts with `env:` names
 * an environment variable that holds the real value, so passwords can stay out of git.
 */
export type TestAccountTemplate = Readonly<Record<string, string>>;

/** The parsed and validated `crashbuddy.journeys.json`. */
export interface JourneyFile {
  readonly accounts: Readonly<Record<string, TestAccountTemplate>>;
  readonly journeys: readonly Journey[];
  /** Name of a journey that logs in. The explorer plays it first, then explores as that user. */
  readonly loginJourney?: string;
}
