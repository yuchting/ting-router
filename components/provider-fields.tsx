import { FORMAT_LABELS, PROVIDER_FORMATS, type Protocol } from "../shared/provider-types.ts";
import { Select } from "./ui.tsx";

export function FormatSelect({
  value,
  formats = PROVIDER_FORMATS,
  labels = FORMAT_LABELS,
  describedBy,
  onChange,
}: {
  value?: Protocol;
  formats?: readonly Protocol[];
  labels?: Record<Protocol, string>;
  /** The id of a hint about the choice. */
  describedBy?: string;
  onChange?(next: Protocol): void;
}) {
  return (
    <Select
      label="API format"
      name="format"
      aria-describedby={describedBy}
      {...(onChange
        ? { value: value ?? formats[0], onChange: (event) => onChange(event.target.value as Protocol) }
        : { defaultValue: value ?? formats[0] })}
    >
      {formats.map((format) => <option key={format} value={format}>{labels[format]}</option>)}
    </Select>
  );
}

export function BaseUrlHint({ formats = PROVIDER_FORMATS }: { formats?: readonly Protocol[] }) {
  const [openai, anthropic] = [formats.some((format) => format !== "anthropic-messages"), formats.includes("anthropic-messages")];
  return (
    <p className="text-body-sm text-ink-subtle">
      {openai && <>For the OpenAI formats the URL usually ends in <code>/v1</code>.</>}{openai && anthropic && " "}
      {anthropic && <>For Anthropic Messages leave <code>/v1</code> out.</>}
    </p>
  );
}
