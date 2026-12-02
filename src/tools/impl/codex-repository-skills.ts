import { cloudSkillDirectoryRevision } from "@/utils/cloud-repository-roots";

export async function registerCodexSkillRoots(
  skillRoots: readonly string[],
  setExtraRoots: (roots: string[]) => Promise<unknown>,
): Promise<(() => Promise<void>) | undefined> {
  const roots = [...skillRoots];
  if (roots.length === 0) return undefined;

  const revision = () => JSON.stringify(roots.map(cloudSkillDirectoryRevision));
  let registered = revision();
  await setExtraRoots(roots);
  return async () => {
    const current = revision();
    if (current === registered) return;
    await setExtraRoots(roots);
    registered = current;
  };
}
