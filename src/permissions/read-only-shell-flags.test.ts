import { describe, expect, test } from "bun:test";
import { isReadOnlyShellCommand } from "./read-only-shell";

describe("read-only shell write and execute flags", () => {
  test.each([
    "sed 's/a/b/g' f",
    "sed -n '1,20p' f",
    "sed -ne '1p' f",
    "sed -E -n '2,/b/p' f",
    "sed '$d' f",
    "sed 's#^/tmp/x#.#' f",
    "sed '1a text' f",
    "sed -n '$=' f",
    "sed '5q' f",
    "sort -rn -k2 f",
    "sort --reverse f",
    "tree -L 2",
    "tree -a -I node_modules",
    "xxd f",
    "xxd -l 64 f",
    "xxd -c 16 -g 1 f",
    "yq -o json . f",
    "yq '.a' f",
  ])("allows read-only form: %s", (command) => {
    expect(isReadOnlyShellCommand(command)).toBe(true);
  });

  test.each([
    "sed -i 's/a/b/' f",
    "sed --in-place=.bak 's/a/b/' f",
    "sed -ni 's/a/b/' f",
    "sed -f script.sed f",
    "sed --file=script.sed f",
    "sed 'e whoami' f",
    "sed '1e whoami' f",
    "sed 's/a/b/e' f",
    "sed 's/a/b/w out' f",
    "sed 's/a/b/W out' f",
    "sed '1w out' f",
    "sed '1W out' f",
    "sed '1r other' f",
    "sed '1R other' f",
    "sed -e 1p -e 'w out' f",
    "sed '\\#x#e cmd' f",
    "sed 'not a sed command' f",
    "sed '{ 1p' f",
    "sort -o out f",
    "sort -rnoout f",
    "sort --output out f",
    "sort --output=out f",
    "sort --out=out f",
    "sort --compress-program=gzip f",
    "sort ../outside.txt",
    "tree -o out",
    "tree -Lo 2 out",
    "tree -R",
    "xxd f out",
    "xxd - out",
    "xxd -r f",
    "xxd -r -p f",
    "yq -i '.a = 1' f",
    "yq --inplace '.a = 1' f",
    "yq -Pi '.a = 1' f",
  ])("requires approval for write or execute form: %s", (command) => {
    expect(isReadOnlyShellCommand(command)).toBe(false);
  });
});
