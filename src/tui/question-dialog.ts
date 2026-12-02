import { Input } from "@earendil-works/pi-tui";
import type { AskUserQuestion } from "@/ask-user-question";
import { type Choice, Picker } from "@/tui/picker";
export class QuestionDialog extends Picker {
  constructor(
    questions: readonly AskUserQuestion[],
    submit: (answers?: Record<string, string>) => void,
  ) {
    super("Question", () => submit(), false);
    const answers: Record<string, string> = {};
    const show = (index: number) => {
      const q = questions[index];
      if (!q) return submit(answers);
      this.title = q.question;
      const selected = new Set<string>();
      const finish = (value: string) => {
        answers[q.question] = value;
        show(index + 1);
      };
      const other = new Input({ prompt: "Other: " });
      const refresh = () => {
        const rows: Choice[] = q.options.map((o, i) => ({
          label: `${i + 1}. ${selected.has(o.label) ? "✓ " : ""}${o.label}`,
          description: o.description,
          choose: () => {
            if (!q.multiSelect) return finish(o.label);
            if (selected.has(o.label)) selected.delete(o.label);
            else selected.add(o.label);
            refresh();
          },
        }));
        rows.push({
          label: "Other",
          input: other,
          choose: () => {
            if (other.getValue().trim())
              finish([...selected, other.getValue().trim()].join(", "));
          },
        });
        if (q.multiSelect)
          rows.push({
            label: "Submit",
            choose: () => {
              if (selected.size) finish([...selected].join(", "));
            },
          });
        this.replace(rows);
      };
      refresh();
    };
    show(0);
  }
}
