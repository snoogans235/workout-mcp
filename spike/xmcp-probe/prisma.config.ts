import { defineConfig } from "prisma/config";

// Generation needs no database connection.
export default defineConfig({
  schema: "prisma/schema.prisma",
});
