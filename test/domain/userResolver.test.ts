import { describe, expect, it } from "vitest"
import type { Env } from "../../src/config/env"
import { resolveIdentity } from "../../src/domain/userResolver"
import { FakeD1 } from "../testUtils/fakeD1"

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

const baseEnv = {
  MOM_LINE_USER_ID: "MOM_LINE",
  MOM_TELEGRAM_CHAT_ID: "MOM_TG",
  SON_LINE_USER_ID: "SON_LINE",
  SON_TELEGRAM_CHAT_ID: "SON_TG",
  FAMILY_LINE_USER_IDS: "AUNT_LINE",
  FAMILY_TELEGRAM_CHAT_IDS: "AUNT_TG"
} as Env

describe("resolveIdentity", () => {
  it("prefers members table identities over legacy env fallback", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 2 })
    fake.addMember({
      household_id: 2,
      role: "elder",
      label: "阿嬤",
      line_user_id: "MOM_LINE",
      can_admin: 0
    })

    const identity = await resolveIdentity(baseEnv, asD1(fake), "line", "MOM_LINE")

    expect(identity).toEqual({
      householdId: 2,
      role: "elder",
      label: "阿嬤",
      canAdmin: false,
      source: "db"
    })
  })

  it("falls back to the default household for legacy secrets", async () => {
    const identity = await resolveIdentity(baseEnv, asD1(new FakeD1()), "telegram", "SON_TG")

    expect(identity).toEqual({
      householdId: 1,
      role: "caregiver",
      label: "兒子",
      canAdmin: true,
      source: "env"
    })
  })

  it("recognizes an additional elder LINE user id", async () => {
    const fakeExtraElderId = "U00000000000000000000000000000002"
    const identity = await resolveIdentity(
      { ...baseEnv, MOM_LINE_USER_IDS: fakeExtraElderId },
      asD1(new FakeD1()),
      "line",
      fakeExtraElderId
    )

    expect(identity?.role).toBe("elder")
    expect(identity?.label).toBe("媽媽")
  })

  it("returns null for unknown senders", async () => {
    const identity = await resolveIdentity(baseEnv, asD1(new FakeD1()), "line", "UNKNOWN")

    expect(identity).toBeNull()
  })
})
