// 檔案用途：驗證照護通知目標會優先使用家庭自己的 LINE 群組。
// 所在層：test/domain；以 FakeD1 覆蓋多租戶群組與舊單戶 fallback。
// 主要關聯：src/domain/memberDelivery.ts、src/db/repo.ts 與 LINE 推送流程。

import { describe, expect, it } from "vitest"
import type { Env } from "../../src/config/env"
import * as repo from "../../src/db/repo"
import {
  getCaregiverLineTargetIds,
  getCaregiverLineTargets,
  getElderDeliveryTarget
} from "../../src/domain/memberDelivery"
import { FakeD1 } from "../testUtils/fakeD1"

const env = {
  MOM_LINE_USER_ID: "MOM_LINE",
  LINE_GROUP_ID: "LEGACY_GROUP",
  SON_LINE_USER_ID: "SON_LINE"
} as Env

const asD1 = (fake: FakeD1) => fake as unknown as D1Database

describe("member delivery LINE group vs caregiver private precedence", () => {
  it("routes elder messages to the household group while keeping caregiver notices private to caregivers", async () => {
    const fake = new FakeD1()
    await repo.setLineGroupId(asD1(fake), "HOUSEHOLD_GROUP")

    await expect(getElderDeliveryTarget(asD1(fake), env)).resolves.toEqual({
      lineTargetId: "HOUSEHOLD_GROUP"
    })
    await expect(getCaregiverLineTargetIds(asD1(fake), env)).resolves.toEqual(["SON_LINE"])
  })

  it("prefers DB caregiver line_user_ids over env fallback and isolates non-default households", async () => {
    const fake = new FakeD1()
    fake.addHousehold({ id: 2 })
    fake.addMember({ household_id: 2, role: "caregiver", line_user_id: "CAREGIVER_2" })
    fake.addHousehold({ id: 3 })

    await expect(getCaregiverLineTargetIds(asD1(fake), env, 2)).resolves.toEqual(["CAREGIVER_2"])
    await expect(getCaregiverLineTargets(asD1(fake), env, 2)).resolves.toEqual({
      targetIds: ["CAREGIVER_2"],
      isGroupFallback: false
    })
    await expect(getCaregiverLineTargetIds(asD1(fake), env, 3)).resolves.toEqual([])
    await repo.setLineGroupId(asD1(fake), "GROUP_3", 3)
    await expect(getCaregiverLineTargets(asD1(fake), env, 3)).resolves.toEqual({
      targetIds: ["GROUP_3"],
      isGroupFallback: true
    })
    await expect(getElderDeliveryTarget(asD1(fake), env, 3)).resolves.toEqual({
      lineTargetId: "GROUP_3"
    })
  })
})
