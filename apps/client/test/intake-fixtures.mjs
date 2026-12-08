export function eanBars(code) {
  const digits = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
  const parity = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];
  const right = (digit) => digits[digit].replace(/[01]/g, (bit) => bit === "0" ? "1" : "0");
  const left = [...code.slice(1, 7)].map((digit, i) => parity[code[0]][i] === "L" ? digits[digit] : [...right(digit)].reverse().join(""));
  return `101${left.join("")}01010${[...code.slice(7)].map(right).join("")}101`;
}

export async function uploadPng(page, pixels, name) {
  const png = await page.evaluate((pixels) => {
    const canvas = document.createElement("canvas");
    const matrix = pixels.length !== 1;
    canvas.width = (pixels[0].length + 24) * 5;
    canvas.height = matrix ? (pixels.length + 24) * 5 : 155;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "black";
    pixels.forEach((row, y) => row.forEach((black, x) => {
      if (black) ctx.fillRect((x + 12) * 5, matrix ? (y + 12) * 5 : 20, 5, matrix ? 5 : 115);
    }));
    return canvas.toDataURL("image/png").split(",")[1];
  }, pixels);
  return { name: `${name}.png`, mimeType: "image/png", buffer: Buffer.from(png, "base64") };
}

export async function syntheticCard(page) {
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 750;
    canvas.height = 410;
    const pen = canvas.getContext("2d");
    pen.fillStyle = "white";
    pen.fillRect(0, 0, 750, 410);
    pen.fillStyle = "black";
    pen.font = "42px sans-serif";
    ["Buttered onions", "Serves 4", "Ingredients", "1 cup raw onions", "2 tbsp salted butter"]
      .forEach((line, i) => pen.fillText(line, 30, 70 + 68 * i));
    return canvas.toDataURL("image/png").split(",")[1];
  });
  return { name: "synthetic-recipe.png", mimeType: "image/png", buffer: Buffer.from(base64, "base64") };
}
