export async function load(name: string) {
  const target = './' + name;
  return import(target);
}
