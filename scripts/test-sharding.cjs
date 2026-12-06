const durations = require("./test-durations-ms.json");

function shardTestFiles(files, shard, weights = durations) {
  if (shard === undefined) return files;
  if (!/^[1-9]\d*\/[1-9]\d*$/u.test(shard)) {
    throw new Error("Expected --shard INDEX/COUNT, with 1 <= INDEX <= COUNT");
  }
  const [index, count] = shard.split("/").map(Number);
  if (!Number.isSafeInteger(count) || index > count) {
    throw new Error("Expected --shard INDEX/COUNT, with 1 <= INDEX <= COUNT");
  }
  const loads = Array(Math.min(count, files.length)).fill(0);
  const selected = new Set();
  const ranked = files.map((file) => ({ file, ms: weights[file] ?? 25 }));
  ranked.sort((a, b) => {
    if (a.ms !== b.ms) return b.ms - a.ms;
    if (a.file === b.file) return 0;
    return a.file < b.file ? -1 : 1;
  });
  for (const { file, ms } of ranked) {
    let lightest = 0;
    for (let i = 1; i < loads.length; i++) {
      if (loads[i] < loads[lightest]) lightest = i;
    }
    loads[lightest] += ms;
    if (lightest === index - 1) selected.add(file);
  }
  return files.filter((file) => selected.has(file));
}

module.exports = { shardTestFiles };
