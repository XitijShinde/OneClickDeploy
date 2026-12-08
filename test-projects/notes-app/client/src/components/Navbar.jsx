import { Link } from "react-router-dom";

const title = import.meta.env.REACT_APP_TITLE || "Student Notes";

export default function Navbar() {
  return (
    <nav style={{ padding: 16, borderBottom: "1px solid #ddd" }}>
      <Link to="/">{title}</Link>
    </nav>
  );
}
