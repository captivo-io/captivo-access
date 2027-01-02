import { db } from "@/lib/db";

/**
 * The resources a person keeps at the top of My access. Kept on the account,
 * so they are the same on every device. Ids only: access ending, or a resource
 * being deleted, needs nothing here, the page shows what the person has.
 */
export const MAX_FAVORITES = 100;

/** Both directions are one statement, so two quick clicks cannot undo each other. False: full, nothing was added. */
export async function setFavorite(userId: string, siteId: string, on: boolean): Promise<boolean> {
  if (!on) {
    await db.$executeRaw`UPDATE "User" SET "favoriteSites" = array_remove("favoriteSites", ${siteId}) WHERE id = ${userId}`;
    return true;
  }
  const n = await db.$executeRaw`UPDATE "User" SET "favoriteSites" = array_append(array_remove("favoriteSites", ${siteId}), ${siteId}) WHERE id = ${userId} AND cardinality(array_remove("favoriteSites", ${siteId})) < ${MAX_FAVORITES}`;
  return n > 0;
}

/**
 * The description an admin wrote for the people with access. Account discovery
 * used to write one of its own, naming the resource it came from: that one was
 * never meant for them.
 */
export function portalDescription(description: string | null | undefined): string | null {
  const text = description?.trim();
  return text && !/^Taken over from ".*" by account discovery\.$/.test(text) ? text : null;
}
