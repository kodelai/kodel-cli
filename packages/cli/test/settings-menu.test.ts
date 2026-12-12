/** ui_rules (`docs/ui.md`): the settings are a menu of sections, a project's and the node's, each at its address. */
import { expect, test } from "bun:test";
import { nodeSection, nodeSections, projectSection } from "../../ui/src/settings-menu";

test("ui_rules_a_settings_address_opens_its_section_else_the_first", () => {
  expect(projectSection("sources")).toBe("sources");
  expect(projectSection(undefined)).toBe("tasks");
  expect(projectSection("nothing")).toBe("tasks");
  expect(nodeSection("github", false)).toBe("github");
  expect(nodeSection(undefined, false)).toBe("readiness");
});

test("ui_rules_the_app_section_is_there_only_where_the_platform_has_settings", () => {
  expect(nodeSections(false).map((s) => s.id)).not.toContain("app");
  expect(nodeSections(true).map((s) => s.id)).toContain("app");
  expect(nodeSection("app", false)).toBe("readiness");
});

test("the node's own kodel is listed only on a node that updates itself", () => {
  expect(nodeSections(false).map((s) => s.id)).not.toContain("kodel");
  expect(nodeSections(false, true).map((s) => s.id)).toContain("kodel");
  // The address opens it anyway: the section says when the node does not update itself.
  expect(nodeSection("kodel", false)).toBe("kodel");
});
