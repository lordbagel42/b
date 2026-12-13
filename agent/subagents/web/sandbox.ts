import { defineParentSandbox } from "eve/sandbox";

// Only b starts this helper, so it works in b's own Daytona sandbox instead of a default one of its own.
export default defineParentSandbox();
