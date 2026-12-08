// Wrangler bundles *.html and *.txt files as text modules (its default rules).
declare module "*.html" {
  const text: string;
  export default text;
}
declare module "*.txt" {
  const text: string;
  export default text;
}
