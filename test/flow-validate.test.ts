import { describe, expect, it } from "vitest";
import { cleanReview, validateFlow } from "../src/flow-validate";

const material = { name: "雷咒", chant: "四方落雷轰击敌人，随后巨剑从天而降", remarks: "要 four 道雷" };
const base = {
  flow_version: 1,
  flair: 70,
  caster_hover: false,
  review: "雷剑双修，学院电路表示抗议。",
  stages: [{ shape: "beam", elements: ["lightning"], delivery: "instant", count: 4, volley: { anchor: "sky", layout: "cardinal", cadence: "sync", aim: "focus" } }],
};

describe("flow_version=1 校验", () => {
  it("接受合法单段与多段", () => {
    expect(validateFlow(base, material)).toBeTruthy();
    const multi = {
      ...base,
      stages: [
        { shape: "beam", elements: ["lightning"], delivery: "instant", count: 4 },
        { shape: "sword", elements: ["light"], delivery: "rain", count: 1, evidence: "巨剑从天而降", after: "expire", origin: "contact_point", transition: "emerge" },
      ],
    };
    const out = validateFlow(multi, material)!;
    expect((out.stages as any[]).length).toBe(2);
    expect((out.stages as any[])[1].size).toBe("large"); // 继承前段
  });

  it("拒绝未知字段、非法枚举、越界数量", () => {
    expect(validateFlow({ ...base, exec: "rm -rf" }, material)).toBeNull();
    expect(validateFlow({ ...base, stages: [{ ...base.stages[0], shape: "nuke" }] }, material)).toBeNull();
    expect(validateFlow({ ...base, stages: [{ ...base.stages[0], elements: ["plasma"] }] }, material)).toBeNull();
    expect(validateFlow({ ...base, stages: [{ ...base.stages[0], count: 13 }] }, material)).toBeNull();
    expect(validateFlow({ ...base, stages: [{ ...base.stages[0], count: 6 }] }, material)).toBeNull(); // beam ≤5
    expect(validateFlow({ ...base, stages: [{ ...base.stages[0], effects: ["split"] }] }, material)).toBeNull();
    expect(validateFlow({ ...base, stages: [{ ...base.stages[0], effects: [{ type: "explosion", otherwise: "slow" }] }] }, material)).toBeNull();
    expect(validateFlow({ ...base, flow_version: 2 }, material)).toBeNull();
    expect(validateFlow({ ...base, stages: [] }, material)).toBeNull();
    expect(validateFlow({ ...base, flair: 101 }, material)).toBeNull();
  });

  it("第二段起必须携带衔接字段；无依据证据被截断", () => {
    const missing = { ...base, stages: [base.stages[0], { shape: "sword", elements: ["light"], delivery: "rain", count: 1 }] };
    expect(validateFlow(missing, material)).toBeNull();
    const noEvidence = {
      ...base,
      stages: [base.stages[0], { shape: "sword", elements: ["light"], delivery: "rain", count: 1, evidence: "并不存在的短语", after: "expire", origin: "contact_point", transition: "emerge" }],
    };
    const out = validateFlow(noEvidence, material)!;
    expect((out.stages as any[]).length).toBe(1);
  });

  it("land 衔接需要前段击飞/引力/浮空/抓抛", () => {
    const stage2 = { shape: "meteor", elements: ["earth"], delivery: "rain", count: 1, evidence: "巨剑从天而降", after: "land", origin: "landing_point", transition: "burst" };
    const without = { ...base, stages: [base.stages[0], stage2] };
    expect((validateFlow(without, material)!.stages as any[]).length).toBe(1);
    const withLaunch = { ...base, stages: [{ ...base.stages[0], effects: ["launch"] }, stage2] };
    expect((validateFlow(withLaunch, material)!.stages as any[]).length).toBe(2);
  });

  it("caster_forms 规则：单段、mount/flight 互斥", () => {
    const forms = { ...base, caster_forms: ["flight"], flight_mode: "sword", stages: [{ shape: "ring", elements: ["wind"], delivery: "instant", count: 1, target: "self" }] };
    expect(validateFlow(forms, material)).toBeTruthy();
    expect(validateFlow({ ...forms, caster_forms: ["flight", "mount"] }, material)).toBeNull();
    expect(validateFlow({ ...forms, stages: [...forms.stages, forms.stages[0]] }, material)).toBeNull();
    const mount = { ...base, caster_forms: ["mount"], ground_mount: "tiger", stages: forms.stages };
    expect(validateFlow(mount, material)).toBeTruthy();
    expect(validateFlow({ ...mount, ground_mount: "dragon" }, material)).toBeNull();
  });

  it("flock 需要 variant；条件效果合法", () => {
    const flock = { ...base, stages: [{ shape: "flock", variant: "phoenix", elements: ["fire"], delivery: "projectile", count: 1, attack: "wave", shots: 5, volley: { cadence: "sync" } }] };
    expect(validateFlow(flock, material)).toBeTruthy();
    expect(validateFlow({ ...flock, stages: [{ ...flock.stages[0], variant: undefined }] }, material)).toBeTruthy(); // 默认 crane
    expect(validateFlow({ ...flock, stages: [{ ...flock.stages[0], shots: 6 }] }, material)).toBeNull();
    const cond = { ...base, stages: [{ ...base.stages[0], effects: [{ type: "explosion", when: "freeze", otherwise: "slow" }] }] };
    expect(validateFlow(cond, material)).toBeTruthy();
  });

  it("review 清洗与游戏一致", () => {
    expect(cleanReview("火球排队上岗，学院走廊禁止玩火。")).toBe("火球排队上岗，学院走廊禁止玩火。");
    expect(cleanReview("短")).toBe("");
    expect(cleanReview("看这个 https://evil.do 链接")).toBe("");
    expect(cleanReview("代码`注入`不行")).toBe("");
    expect(cleanReview("这是一句足够长的评语但是后面还有多余的话会被截断")).toBe("这是一句足够长的评语但是后面还有多余的话会被截断。");
    expect(validateFlow({ ...base, review: "" }, material)).toBeNull();
  });
});