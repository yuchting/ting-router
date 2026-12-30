// The rules of the repository, for the one directory that its own configuration leaves out. ESLint would find a file with its usual name by itself.
import base from "../../eslint.config.mjs";

export default base.filter((entry) => !(entry.ignores && Object.keys(entry).length === 1));
