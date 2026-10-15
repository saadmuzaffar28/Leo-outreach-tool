"use client";

import { useMemo } from "react";
import Link from "next/link";
import { Button, Label, Select, TextInput } from "@/components/ui";

export interface FollowUpTemplateOption {
  id: string;
  name: string;
  subject: string;
  body: string;
}

export interface FollowUpStepValue {
  templateId: string;
  delayDays: number;
}

export interface FollowUpSequenceValue {
  enabled: boolean;
  steps: FollowUpStepValue[];
}

export const FOLLOWUP_MAX_STEPS = 5;
export const FOLLOWUP_DEFAULT_DELAY_DAYS = 14;

export function makeDefaultStep(): FollowUpStepValue {
  return { templateId: "", delayDays: FOLLOWUP_DEFAULT_DELAY_DAYS };
}

/** Small helper for the "scheduled day" column: cumulative sum of delays. */
export function cumulativeDays(steps: FollowUpStepValue[]): number[] {
  let acc = 0;
  return steps.map((s) => {
    const d = Number.isFinite(Number(s.delayDays)) ? Math.max(1, Math.round(Number(s.delayDays))) : FOLLOWUP_DEFAULT_DELAY_DAYS;
    acc += d;
    return acc;
  });
}

/**
 * Follow-up Sequence editor. Additive by design: the sequence is off until the
 * operator turns it on, and up to five ordered steps can be configured with a
 * template and a per-step delay. Nothing here forces enabling.
 */
export function FollowUpSequenceEditor({
  templates,
  value,
  onChange,
}: {
  templates: FollowUpTemplateOption[];
  value: FollowUpSequenceValue;
  onChange: (next: FollowUpSequenceValue) => void;
}) {
  const days = useMemo(() => cumulativeDays(value.steps), [value.steps]);

  function setStep(index: number, patch: Partial<FollowUpStepValue>) {
    const steps = value.steps.map((s, i) => (i === index ? { ...s, ...patch } : s));
    onChange({ ...value, steps });
  }
  function addStep() {
    if (value.steps.length >= FOLLOWUP_MAX_STEPS) return;
    onChange({ ...value, enabled: true, steps: [...value.steps, makeDefaultStep()] });
  }
  function removeStep(index: number) {
    onChange({ ...value, steps: value.steps.filter((_, i) => i !== index) });
  }

  return (
    <div>
      <Label>Follow-up sequence</Label>
      <label className="mt-1 flex items-start gap-2 text-sm text-slate-700">
        <input
          type="checkbox"
          checked={value.enabled}
          onChange={(e) => {
            const enabled = e.target.checked;
            const steps =
              enabled && value.steps.length === 0 ? [makeDefaultStep()] : value.steps;
            onChange({ enabled, steps });
          }}
          className="mt-0.5 h-4 w-4 rounded border-slate-300"
        />
        <span>
          Send automatic follow-ups to contacts who don&apos;t reply.
          <span className="block text-xs text-slate-500">
            Off by default. Each step is scheduled from the actual send time of the
            previous message — never from the campaign start. A genuine reply, hard
            bounce, or unsubscribe cancels the rest of that contact&apos;s sequence.
          </span>
        </span>
      </label>

      {value.enabled ? (
        <div className="mt-3 space-y-3">
          {templates.length === 0 ? (
            <p className="text-xs text-slate-500">
              No templates yet.{" "}
              <Link href="/templates/new" className="font-medium underline">
                Create one
              </Link>{" "}
              to use as a follow-up.
            </p>
          ) : null}

          {value.steps.map((step, i) => {
            const tpl = templates.find((t) => t.id === step.templateId);
            return (
              <div key={i} className="rounded-lg border border-slate-200 p-3">
                <div className="flex items-center justify-between">
                  <p className="text-sm font-medium text-slate-800">Follow-up {i + 1}</p>
                  <div className="flex items-center gap-2">
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600">
                      ~day {days[i]}
                    </span>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => removeStep(i)}
                      className="px-2 py-1 text-xs"
                    >
                      Remove
                    </Button>
                  </div>
                </div>
                <div className="mt-2 grid gap-2 sm:grid-cols-[2fr_1fr]">
                  <div>
                    <Label>Template</Label>
                    <Select
                      value={step.templateId}
                      onChange={(e) => setStep(i, { templateId: e.target.value })}
                    >
                      <option value="">Select template…</option>
                      {templates.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div>
                    <Label>Send after (days)</Label>
                    <TextInput
                      type="number"
                      min={1}
                      max={365}
                      value={step.delayDays}
                      onChange={(e) =>
                        setStep(i, { delayDays: Number(e.target.value) || FOLLOWUP_DEFAULT_DELAY_DAYS })
                      }
                    />
                  </div>
                </div>
                {tpl ? (
                  <div className="mt-2 rounded-lg border border-slate-100 bg-slate-50 p-3 text-sm">
                    <p className="text-xs uppercase tracking-wide text-slate-400">Preview</p>
                    <p className="mt-1 font-medium text-slate-800">Subject: {tpl.subject}</p>
                    <pre className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap font-sans text-xs leading-relaxed text-slate-600">
                      {tpl.body}
                    </pre>
                  </div>
                ) : null}
              </div>
            );
          })}

          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={addStep}
              disabled={value.steps.length >= FOLLOWUP_MAX_STEPS}
            >
              Add follow-up
            </Button>
            <span className="text-xs text-slate-500">
              {value.steps.length}/{FOLLOWUP_MAX_STEPS} steps
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
