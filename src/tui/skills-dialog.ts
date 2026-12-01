import { fuzzyFilter } from "@earendil-works/pi-tui";
import type { Skill } from "@/cli/app/terminal-snapshot";
import { ListDialog, pointer } from "@/tui/list-dialog";
import { sanitizeLine } from "@/tui/sanitize";
import type { TuiSession } from "@/tui/session-port";
import { theme } from "@/tui/theme";

export class SkillsDialog extends ListDialog<Skill> {
  private skills: Skill[] = [];

  constructor(
    private readonly session: Pick<TuiSession, "toggleSkill" | "closeSkills">,
  ) {
    super();
  }

  update(skills: readonly Skill[]): void {
    this.skills = [...skills].sort((a, b) => a.label.localeCompare(b.label));
    this.filter();
  }

  private filter(): void {
    const query = this.search.getValue();
    const selected = this.current();
    this.setVisible(
      query
        ? fuzzyFilter(
            this.skills,
            query,
            (skill) => `${skill.label} ${skill.name}`,
          )
        : this.skills,
      (skill) => skill.path === selected?.path,
    );
  }

  protected override onQueryChange(): void {
    this.filter();
  }

  protected choose(skill: Skill): void {
    void this.session.toggleSkill(skill.path);
  }

  protected cancel(): void {
    this.session.closeSkills();
  }

  protected title(): string {
    return "Skills";
  }

  protected rowHeight(): number {
    return 1;
  }

  protected rowLines(skill: Skill, active: boolean): string[] {
    const label = sanitizeLine(skill.label);
    const state = skill.fixed
      ? theme.faint(" · installed")
      : skill.enabled
        ? theme.success(" · enabled")
        : theme.faint(" · enable");
    const description = sanitizeLine(skill.description);
    return [
      pointer(active) +
        (active ? theme.accentBold(label) : label) +
        state +
        (description ? theme.dim(` · ${description}`) : ""),
    ];
  }

  protected emptyText(): string {
    return this.search.getValue() ? "No matching skills" : "No skills found";
  }

  protected hint(): string {
    return "Enter toggle · ↑↓ navigate · Esc close";
  }
}
