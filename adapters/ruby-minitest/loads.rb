# Parse source without executing repository code or loading its gems.
require "json"
require "ripper"

LOADERS = %w[require require_relative].freeze
OPAQUE = %w[
  $LOAD_PATH $: $LOADED_FEATURES $" autoload load eval instance_eval class_eval
  module_eval instance_exec class_exec module_exec define_method
  define_singleton_method const_missing const_get const_set remove_const
  send __send__ public_send method public_method instance_method
  require_relative require system exec spawn fork open syscall trap
  File IO Dir ENV Kernel ObjectSpace Process Open3 Fiddle RubyVM Bundler
].freeze

def inspect_source(source)
  ast = Ripper.sexp(source)
  return { issue: "syntax" } unless ast

  loads = []
  approved = {}
  nodes = [ast]
  until nodes.empty?
    node = nodes.pop
    name, args =
      case node[0]
      when :command then node[1, 2]
      when :method_add_arg
        [node[1][1], node[2][1]] if node[1][0] == :fcall && node[2][0] == :arg_paren
      end
    if name&.first == :@ident && LOADERS.include?(name[1])
      values = args&.first == :args_add_block && args[2] == false ? args[1] : nil
      literal = values&.size == 1 && values[0][0] == :string_literal ? values[0][1] : nil
      content = literal&.first == :string_content && literal.size == 2 ? literal[1] : nil
      return { issue: name[1] } unless content&.first == :@tstring_content

      approved[name[2]] = true
      loads << [name[1], content[1]]
    end
    nodes.concat(node.grep(Array).reverse)
  end

  Ripper.lex(source).each do |position, type, token, _state|
    next if approved[position]
    if type == :on_backtick || (type == :on_kw && %w[alias undef].include?(token)) ||
       (%i[on_const on_ident on_gvar on_op].include?(type) && OPAQUE.include?(token))
      return { issue: token }
    end
  end
  { loads: loads }
end

abort "Ruby 3.4 or later is required" if (RUBY_VERSION.split(".").first(2).map(&:to_i) <=> [3, 4]) < 0
puts JSON.generate(JSON.parse(STDIN.read).map { |source| inspect_source(source) })
