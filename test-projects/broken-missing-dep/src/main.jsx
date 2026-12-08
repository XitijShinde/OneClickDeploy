import React from "react";
import axios from "axios";
import { helper } from "@scope/thing/sub/deep";
import { local } from "@/lib/util";
import fs from "node:fs";
import type { Thing } from "some-types-only";

export default function App() {
  return <div>{String([React, axios, helper, local, fs])}</div>;
}
