import assert from "node:assert/strict";
import test from "node:test";
import { shouldTriggerGoalAutorun } from "../dist/tools/agent_session.js";

for (const mode of ["observe", "recommend", "stage"]) {
  test(`task completion cannot autorun a ${mode} goal, even with stale enable flags`, () => {
    const decision = shouldTriggerGoalAutorun(
      { getGoalById: () => ({ autonomy_mode: mode }) },
      { metadata: { plan_dispatch: { autorun_goal_on_completion: true } } },
      { plan: { goal_id: "current-goal", metadata: { workflow_autorun_enabled: true } }, step: {} }
    );
    assert.equal(decision.enabled, false);
    assert.equal(decision.reason, "goal-autonomy-disabled");
  });
}

test("bounded execution continues on completion while an explicit dispatch disable still wins", () => {
  const storage = { getGoalById: () => ({ autonomy_mode: "execute_bounded" }) };
  const context = { plan: { goal_id: "current-goal", metadata: {} }, step: {} };
  assert.equal(shouldTriggerGoalAutorun(storage, { metadata: {} }, context).enabled, true);
  assert.equal(shouldTriggerGoalAutorun(storage, { metadata: { plan_dispatch: { autorun_goal_on_completion: false } } }, context).enabled, false);
  assert.equal(shouldTriggerGoalAutorun({ getGoalById: () => null }, { metadata: {} }, context).enabled, false);
});
