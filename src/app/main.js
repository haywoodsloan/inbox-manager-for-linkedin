LIM.app.start(document.getElementById("root")).catch((e) => {
  const p = document.createElement("p");
  p.className = "fatal";
  p.textContent = "The Inbox Manager could not start: " + (e && e.message ? e.message : String(e));
  document.body.appendChild(p);
});
