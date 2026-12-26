import { FORMAT_LABELS, PROVIDER_FORMATS, type Protocol } from "../shared/provider-types.ts";
import { Select } from "./ui.tsx";

export function FormatSelect({ value }: { value?: Protocol }) {
  return (
    <>
      <Select label="API format" name="format" defaultValue={value ?? "openai-chat"}>
        {PROVIDER_FORMATS.map((format) => <option key={format} value={format}>{FORMAT_LABELS[format]}</option>)}
      </Select>
      <p className="text-body-sm text-ink-subtle">
        For the OpenAI formats the base URL usually ends in <code>/v1</code>. For Anthropic Messages leave <code>/v1</code> out.
      </p>
    </>
  );
}
