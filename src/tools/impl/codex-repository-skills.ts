import { cloudSkillDirectoryRevision } from "@/utils/cloud-repository-roots";

export async function registerCodexRepositorySkills(
  scopedRoots: readonly string[],
  setExtraRoots: (roots: string[]) => Promise<unknown>,
): Promise<(() => Promise<void>) | undefined> {
  if (scopedRoots.length === 0) return undefined;
  const roots = [...scopedRoots];

  const register = () =>
    setExtraRoots(roots).catch((error) => {
      if (error?.code !== -32601) throw error;
    });
  const revision = () => JSON.stringify(roots.map(cloudSkillDirectoryRevision));
  let registered = revision();
  await register();
  return async () => {
    const current = revision();
    if (current === registered) return;
    await register();
    registered = current;
  };
}
