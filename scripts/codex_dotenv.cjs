// Load the same dotenv syntax as the other repository launchers in this Node process.
const fs = require("node:fs");
const path = require("node:path");
const dotenv = require("dotenv");

const filename = process.env.DOTENV_CONFIG_PATH || path.resolve(".env");
if (fs.existsSync(filename)) {
  for (const [name, value] of Object.entries(dotenv.parse(fs.readFileSync(filename, "utf8")))) {
    if (!Object.hasOwn(process.env, name)) process.env[name] = value;
  }
}
