// The compiled library
const { join } = require("node:path");
const lib = join(__dirname, "../../lib");
const built = name => require(join(lib, name));

module.exports = { built };
