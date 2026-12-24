import type { AgentEvent, AgentTurn } from "./agent-types";

/** The turn the page shows between pressing Send and the server's first word. */
export function openingTurn(question: string): AgentTurn {
  return { id: `new:${question.length}:${Date.now()}`, question, outcome: "running", answer: "", steps: [], panels: [], proposals: [], createdAt: new Date().toISOString() };
}

/** One event from the stream applied to the turn on screen. */
export function applyAgentEvent(turn: AgentTurn, event: AgentEvent): AgentTurn {
  switch (event.type) {
    case "thread":
      return { ...turn, id: event.turnId };
    case "delta":
      return { ...turn, answer: turn.answer + event.text };
    case "clear":
      return { ...turn, answer: "" };
    case "step": {
      const known = turn.steps.some((step) => step.id === event.step.id);
      return { ...turn, steps: known ? turn.steps.map((step) => (step.id === event.step.id ? event.step : step)) : [...turn.steps, event.step] };
    }
    case "panel":
      return { ...turn, panels: [...turn.panels.filter((panel) => panel.key !== event.panel.key), event.panel] };
    case "proposal":
      return { ...turn, proposals: [...turn.proposals, event.proposal] };
    case "done":
      return settle({ ...turn, outcome: event.outcome, answer: event.answer });
  }
}

/** A finished turn has nothing still turning on it. */
export function settle(turn: AgentTurn): AgentTurn {
  return { ...turn, steps: turn.steps.map((step) => (step.state === "running" ? { ...step, state: "refused" } : step)) };
}
