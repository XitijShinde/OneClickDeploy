import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { getNote } from "../api";

export default function NoteDetail() {
  const { id } = useParams();
  const [note, setNote] = useState(null);

  useEffect(() => {
    getNote(id).then(setNote);
  }, [id]);

  if (!note) return <p style={{ padding: 16 }}>Loading…</p>;
  return (
    <main style={{ padding: 16 }}>
      <h2>Note #{note.id}</h2>
      <p>{note.text}</p>
    </main>
  );
}
