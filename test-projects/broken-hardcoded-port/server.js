const express = require("express");

const app = express();

app.get("/", (req, res) => res.json({ ok: true }));

// Wrong: the hosting platform chooses the port and passes it in PORT.
app.listen(5000, () => console.log("Listening on 5000"));
