import { NFAState, NFAOptions, createNFAState, epsilonClosure, collectTransitionKeys } from "./nfa";
import { RegexNode } from "./internal";

export interface DFATransition {
  key: string;
  test: (ch: string) => boolean;
  target: number;
}

export interface DFAState {
  transitions: DFATransition[];
  acceptRules: Map<string, number>;
  bestRule?: string;
}

export interface DFA {
  start: number;
  states: DFAState[];
  unionStates: Map<string, number>;
}

function specificity(key: string): number {
  if (key.startsWith("char:")) return 0;
  if (key.startsWith("ci:char:")) return 1;
  if (key.startsWith("intrinsic:")) return 2;
  if (key.startsWith("ci:intrinsic:")) return 3;
  if (key.startsWith("neg:")) return 4;
  return 5;
}

export function buildDFA<TokenType>(rules: Map<string, RegexNode<TokenType>>, ruleOrder: string[]): DFA {
  const nfaStart = createNFAState();
  const options: NFAOptions = { caseInsensitive: false };

  for (const name of ruleOrder) {
    const node = rules.get(name)!;
    const fragment = node.toNFA(options);
    fragment.accept.acceptRules.push(name);
    nfaStart.epsilon.push(fragment.start);
  }

  const startClosure = epsilonClosure(new Set([nfaStart]));
  const dfaStates: DFAState[] = [];
  const closures: Set<NFAState>[] = [];
  const stateKeys = new Map<string, number>();
  const ruleRanks = new Map<string, number>(ruleOrder.map((name, rank) => [name, rank]));

  // state ids are assigned per build so that separate compilations can never collide
  const stateIds = new Map<NFAState, number>();
  let nextId = 0;

  function idOf(state: NFAState): number {
    let id = stateIds.get(state);
    if (id === undefined) {
      id = nextId++;
      stateIds.set(state, id);
    }
    return id;
  }

  function stateKey(closure: Set<NFAState>): string {
    const ids = [...closure].map(idOf).sort((a, b) => a - b);
    return ids.join(",");
  }

  function createDFAState(closure: Set<NFAState>): DFAState {
    const acceptRules = new Map<string, number>();
    for (const state of closure)
      for (const rule of state.acceptRules) if (!acceptRules.has(rule)) acceptRules.set(rule, ruleRanks.get(rule)!);
    return { transitions: [], acceptRules };
  }

  const startKey = stateKey(startClosure);
  stateKeys.set(startKey, 0);
  dfaStates.push(createDFAState(startClosure));
  closures.push(startClosure);

  const queue: number[] = [0];

  while (queue.length > 0) {
    const stateIndex = queue.shift()!;
    const closure = closures[stateIndex];
    const keys = collectTransitionKeys(closure);

    for (const [key, test] of keys) {
      const moveResult = new Set<NFAState>();
      for (const state of closure) {
        for (const transition of state.transitions) {
          if (transition.key === key) moveResult.add(transition.target);
        }
      }

      if (moveResult.size === 0) continue;

      const targetClosure = epsilonClosure(moveResult);
      const targetKey = stateKey(targetClosure);

      let targetIndex: number;
      if (stateKeys.has(targetKey)) {
        targetIndex = stateKeys.get(targetKey)!;
      } else {
        targetIndex = dfaStates.length;
        stateKeys.set(targetKey, targetIndex);
        dfaStates.push(createDFAState(targetClosure));
        closures.push(targetClosure);
        queue.push(targetIndex);
      }

      dfaStates[stateIndex].transitions.push({ key, test, target: targetIndex });
    }

    dfaStates[stateIndex].transitions.sort((a, b) => specificity(a.key) - specificity(b.key));
  }

  return { start: 0, states: dfaStates, unionStates: new Map() };
}

/**
 * The subset construction above builds one target per transition key, but a single
 * character can satisfy multiple keys at once (for example two overlapping character
 * classes). In that case the engine has to move to the union of every matching target,
 * which is exactly what this function represents as a lazily created, memoized state.
 */
export function unionDFAStates(dfa: DFA, indices: number[]): number {
  if (indices.length === 1) return indices[0];

  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const key = sorted.join(",");

  const existing = dfa.unionStates.get(key);
  if (existing !== undefined) return existing;

  const index = dfa.states.length;
  dfa.unionStates.set(key, index);

  const acceptRules = new Map<string, number>();
  const grouped = new Map<string, { test: (ch: string) => boolean; targets: Set<number> }>();

  for (const stateIndex of sorted) {
    const state = dfa.states[stateIndex];

    for (const [rule, rank] of state.acceptRules) {
      const current = acceptRules.get(rule);
      if (current === undefined || rank < current) acceptRules.set(rule, rank);
    }

    for (const transition of state.transitions) {
      let group = grouped.get(transition.key);
      if (group === undefined) {
        group = { test: transition.test, targets: new Set() };
        grouped.set(transition.key, group);
      }
      group.targets.add(transition.target);
    }
  }

  // register the placeholder before computing transitions so self-referential loops resolve to this index
  const state: DFAState = { transitions: [], acceptRules };
  dfa.states.push(state);

  const transitions: DFATransition[] = [];
  for (const [transitionKey, group] of grouped) {
    transitions.push({ key: transitionKey, test: group.test, target: unionDFAStates(dfa, [...group.targets]) });
  }
  transitions.sort((a, b) => specificity(a.key) - specificity(b.key));
  state.transitions = transitions;

  return index;
}

/**
 * Chooses which accepting rule wins for a DFA state, honoring rule order and
 * the optional precedence callback. The result is memoized on the state.
 */
export function bestRuleFor<TokenType>(
  state: DFAState,
  ruleOrder: string[],
  ruleMetadata: Map<string, { tokenType: TokenType }>,
  isHigherPrecedence?: (options: { current: TokenType; next: TokenType }) => boolean
): string {
  if (state.bestRule !== undefined) return state.bestRule;

  let bestRule: string | null = null;

  for (const rule of ruleOrder) {
    if (!state.acceptRules.has(rule)) continue;

    if (bestRule === null) {
      bestRule = rule;
      continue;
    } else {
      const current = ruleMetadata.get(bestRule)!.tokenType;
      const next = ruleMetadata.get(rule)!.tokenType;
      if (isHigherPrecedence?.({ current, next })) bestRule = rule;
    }
  }

  state.bestRule = bestRule!;
  return bestRule!;
}

export function dfaTransition(dfa: DFA, stateIndex: number, ch: string): number | null {
  const state = dfa.states[stateIndex];
  let single: number | null = null;
  let targets: number[] | null = null;

  for (const transition of state.transitions) {
    if (!transition.test(ch)) continue;

    if (single === null) single = transition.target;
    else {
      if (targets === null) targets = [single];
      targets.push(transition.target);
    }
  }

  if (single === null) return null;
  if (targets === null) return single;
  return unionDFAStates(dfa, targets);
}
