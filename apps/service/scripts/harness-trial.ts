export function trialArtifacts(goal: { goal: string; criteria: string[] }, design: string, todos: string[]) {
  if (!todos.length || todos.some(s => !s.trim() || /[\r\n]/.test(s))) throw Error("Expected nonempty implementation TODOs");
  return {
    ".openspec.yaml": "schema: spec-driven\nskip_specs: true\n",
    "proposal.md": "# Proposal\n\n" + goal.goal,
    "design.md": "# Design\n\n" + design,
    "tasks.md": "# Tasks\n\n" + todos.map((c, i) => "- [ ] " + (i + 1) + ". " + c).join("\n"),
  };
}
